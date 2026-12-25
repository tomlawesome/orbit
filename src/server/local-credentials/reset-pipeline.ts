/**
 * THE PIPELINE BEHIND THE FORGOTTEN-PASSWORD FORM (#2172, ADR-0053 §2).
 *
 * The route offers what was typed and answers at once, so the answer cannot
 * depend on the address. Two stages then deal with it, walled off from each
 * other (the bulkhead pattern) so that slow mail never holds up a lookup:
 *
 *  1. The intake: typed texts, looked up one at a time. It is bounded and
 *     drops what does not fit, and one source may hold only a share of it.
 *  2. The sends: account ids, two at a time. An account has one place however
 *     often it is asked for, so there are never more places than accounts.
 *
 * It is memory only: a restart loses what is waiting, and the member asks
 * again.
 */

import { outgoingMailReady } from "@/server/invitations/send";
import { findAccountByEmail } from "@/server/local-credentials";
import {
  createPasswordResetSender,
  CUT_OFF,
  DATABASE_STEP_LIMIT_MS,
  recordPasswordReset,
  steadyClock,
  waitAtMost,
  type PasswordResetSender,
  type ResetClock,
} from "@/server/local-credentials/reset-request";
import type { SetupMailer } from "@/server/local-credentials/setup-mail";

/** How many texts may wait, besides the one being looked up. */
const WAITING_LIMIT = 64;
/** How many places one source may hold, the one being looked up included. */
const SOURCE_SHARE = 8;
/** The longest address there can be; longer text is nobody's. */
const ADDRESS_MAX_LENGTH = 254;
const SENDS_AT_ONCE = 2;
/** How long stopping waits for the rows of the mails on their way. */
const STOP_LIMIT_MS = 3_000;

export interface PasswordResetPipelineOptions {
  /** Supplied by tests; unset means the instance's configured SMTP transport, null means no mail. */
  mailer?: SetupMailer | null;
  clock?: ResetClock;
  /** Whose address a typed text is. */
  lookUp?: (typedAddress: string) => Promise<{ userId: string } | null | undefined>;
  sender?: { handle(accountId: string): Promise<unknown> } & Partial<Pick<PasswordResetSender, "cutShort">>;
}

export interface PasswordResetPipeline {
  /** Returns at once and never throws. `source` is who is asking, where that is known. */
  offer(typedAddress: string, source: string | null): void;
  /** The texts waiting, and the one being looked up. */
  readonly intake: number;
  /** The accounts waiting for a send, and those being worked on. */
  readonly sends: number;
  /** Drops what waits, has each mail on its way write its row, and takes nothing more. Never rejects. */
  stop(): Promise<void>;
}

interface Place {
  /** The trimmed, lower-cased text. */
  key: string;
  typed: string;
  source: string | null;
}

export function createPasswordResetPipeline(options: PasswordResetPipelineOptions = {}): PasswordResetPipeline {
  const {
    mailer,
    clock = steadyClock,
    lookUp = findAccountByEmail,
    sender = createPasswordResetSender({ mailer, clock }),
  } = options;

  /** Oldest first, by key. */
  const waiting = new Map<string, Place>();
  let lookingUp: Place | null = null;
  let cutLookup = () => {};
  /** The lookup worker, while there is something for it to do. */
  let worker: Promise<void> | null = null;

  /** Account ids, oldest first. */
  const toSend = new Set<string>();
  const sending = new Set<string>();

  let stopped: Promise<void> | null = null;

  /* ------------------------------------------------ stage 1: the intake */

  function heldBy(source: string): number {
    let held = lookingUp?.source === source ? 1 : 0;
    for (const place of waiting.values()) if (place.source === source) held += 1;
    return held;
  }

  function offer(typedAddress: string, source: string | null): void {
    if (stopped) return;
    const typed = typedAddress.trim();
    if (typed.length === 0 || typed.length > ADDRESS_MAX_LENGTH) return;
    const key = typed.toLowerCase();
    /* Before the limits: joining a place takes none. */
    if (waiting.has(key) || lookingUp?.key === key) return;
    if (waiting.size >= WAITING_LIMIT || (source !== null && heldBy(source) >= SOURCE_SHARE)) {
      recordPasswordReset("queue_full");
      return;
    }
    waiting.set(key, { key, typed, source });
    /* On a later turn, so no work on an address starts inside the request. */
    worker ??= new Promise<void>((resolve) => { setImmediate(resolve); }).then(lookUpAll);
  }

  async function lookUpAll(): Promise<void> {
    for (let next = waiting.values().next(); !next.done; next = waiting.values().next()) {
      lookingUp = next.value;
      waiting.delete(next.value.key);
      await lookUpOne(next.value.typed);
      lookingUp = null;
    }
    worker = null;
  }

  /** Never rejects: one text must not cost those behind it their turn. */
  async function lookUpOne(typed: string): Promise<void> {
    const lookup = waitAtMost(clock, DATABASE_STEP_LIMIT_MS, (async () => {
      if (!await outgoingMailReady(mailer)) return "mail_not_configured";
      return stopped ? null : await lookUp(typed) ?? null;
    })());
    cutLookup = lookup.cut;
    /* A lookup that fails is the database's trouble too, and says so. */
    const answer = await lookup.result.catch((): typeof CUT_OFF => CUT_OFF);
    if (stopped) return;
    if (answer === CUT_OFF) recordPasswordReset("database_slow");
    else if (answer === "mail_not_configured") recordPasswordReset("mail_not_configured");
    else if (answer === null) recordPasswordReset("not_eligible");
    else handOver(answer.userId);
  }

  /* ------------------------------------------------- stage 2: the sends */

  function handOver(accountId: string): void {
    if (toSend.has(accountId) || sending.has(accountId)) return;
    toSend.add(accountId);
    startSends();
  }

  function startSends(): void {
    for (const accountId of toSend) {
      if (sending.size >= SENDS_AT_ONCE) return;
      toSend.delete(accountId);
      sending.add(accountId);
      void takeTurn(accountId);
    }
  }

  async function takeTurn(accountId: string): Promise<void> {
    try {
      await sender.handle(accountId);
    } catch {
      /* A sender logs its own outcome and does not reject. One that did must
         not cost the accounts behind it their turn. */
    }
    sending.delete(accountId);
    startSends();
  }

  /* ------------------------------------------------------------ stopping */

  async function shutDown(): Promise<void> {
    const dropped = waiting.size > 0 || lookingUp !== null || toSend.size > 0;
    waiting.clear();
    toSend.clear();
    cutLookup();
    /* It has nothing left and its lookup is cut off, so it ends at once. */
    await worker;

    const cut = sender.cutShort?.();
    if (dropped || cut?.dropped) recordPasswordReset("dropped_at_shutdown");
    if (cut) await waitAtMost(clock, STOP_LIMIT_MS, cut.written).result;
  }

  return {
    offer,
    get intake() {
      return waiting.size + (lookingUp ? 1 : 0);
    },
    get sends() {
      return toSend.size + sending.size;
    },
    stop() {
      if (!stopped) {
        let done = () => {};
        /* Set before anything is cut, so nothing cut hands work on. */
        stopped = new Promise<void>((resolve) => { done = resolve; });
        void shutDown().then(done, done);
      }
      return stopped;
    },
  };
}

/** The one pipeline this Orbit has, which the route offers to. */
export const passwordResetPipeline = createPasswordResetPipeline();
