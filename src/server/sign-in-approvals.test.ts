import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError, PasswordChangeRequiredError } from "@/lib/auth/errors";
import { MetadataCipher } from "@/server/metadata/fields";

/**
 * The second factor's own arithmetic (#1033, ADR-0027), against an in-memory
 * stand-in for the database.
 *
 * WHY A FAKE AND NOT THE INTEGRATION SUITE. What is pinned here is not SQL --
 * it is the rules a reader's account hangs on: a link that spends once, an
 * approval only the waiting browser can collect, ten minutes, a minute
 * between sends and five sends an hour. Those have to be checkable in the
 * fast suite, on every change, without a PostgreSQL container; the migration
 * and the columns themselves are the integration suite's job.
 *
 * THE FAKE UNDERSTANDS EXACTLY WHAT THIS MODULE ASKS FOR and nothing more:
 * `and`-joined `=`, `is null` and `>` over one table, one aggregate (the
 * hourly send count), and a transaction that is simply the same store. A
 * query shape the module does not use is a query shape this fake cannot run,
 * which is deliberate -- a general fake database would be a second, untested
 * implementation of PostgreSQL living in the test directory.
 */

const APP_URL = "https://orbit.example.invalid";

/** One row as the store holds it, in the module's own JS property names. */
type Row = Record<string, unknown>;

const testKey = vi.hoisted(() => ({
  scope: "instance" as const,
  householdId: null,
  keyId: "test-key",
  dataKey: Buffer.alloc(32, 9),
}));

const store = vi.hoisted(() => ({
  approvals: [] as Row[],
  sends: [] as Row[],
  credentials: [] as Row[],
  users: [] as Row[],
  audit: [] as Row[],
  nextId: 1,
}));

/* #1629: whether outgoing mail is set up is the sending row's answer
   (`sendingConfigured`), so the second factor's door is driven through it
   here; the row itself is mail-sending-settings-1629's to test. Until a case
   says otherwise the real answer is used. */
const sending = vi.hoisted(() => ({
  sendingConfigured: vi.fn<() => Promise<boolean>>(),
  real: (async () => false) as () => Promise<boolean>,
}));
vi.mock("@/server/mail-in/sending-settings", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/mail-in/sending-settings")>();
  sending.real = original.sendingConfigured;
  sending.sendingConfigured.mockImplementation(sending.real);
  return { ...original, sendingConfigured: sending.sendingConfigured };
});

/* #1896: the send, passed straight through unless a case asks it to throw
   after the mail has gone -- the one way the approval's own mailing step can
   throw rather than report, since the provider's failures are caught inside. */
const sendHook = vi.hoisted(() => ({ throwAfterSend: null as Error | null }));
vi.mock("@/server/invitations/send", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/invitations/send")>();
  return {
    ...original,
    sendBoundedMail: async (...args: Parameters<typeof original.sendBoundedMail>) => {
      const outcome = await original.sendBoundedMail(...args);
      if (sendHook.throwAfterSend) throw sendHook.throwAfterSend;
      return outcome;
    },
  };
});

vi.mock("@/server/metadata/fields", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/metadata/fields")>();
  return {
    ...original,
    /* An unlocked reader over a fixed test key: what this module needs of
       the cipher is only "give me the address", and #969's own tests own the
       question of what happens when it cannot. */
    openInstanceMetadataReader: async () => new original.MetadataCipher(testKey),
  };
});

vi.mock("@/db", async () => {
  const schema = await import("@/db/schema");

  /** SQL column name -> the JS property the module writes and reads. */
  function columnKeys(table: Record<string, { name?: string }>): Map<string, string> {
    const keys = new Map<string, string>();
    for (const [property, column] of Object.entries(table)) {
      if (column && typeof column === "object" && typeof column.name === "string") keys.set(column.name, property);
    }
    return keys;
  }

  /** Which of the three tables a builder was pointed at. */
  function rowsFor(table: unknown): Row[] {
    if (table === schema.signInApprovals) return store.approvals;
    if (table === schema.signInApprovalSends) return store.sends;
    if (table === schema.localCredentials) return store.credentials;
    if (table === schema.users) return store.users;
    if (table === schema.auditLog) return store.audit;
    throw new Error("the fake database was handed a table it does not hold");
  }

  /** The condition, flattened to [column | operator | value] in written order. */
  function tokens(node: unknown, out: unknown[] = []): unknown[] {
    if (node === null || node === undefined) return out;
    const shape = (node as { constructor?: { name?: string } }).constructor?.name;
    if (shape === "SQL") {
      for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) tokens(chunk, out);
      return out;
    }
    if (shape === "StringChunk") {
      for (const piece of (node as { value: string[] }).value) {
        const word = piece.trim();
        if (word === "(" || word === ")") out.push({ paren: word });
        else if (word) out.push({ op: word });
      }
      return out;
    }
    if (shape === "Param") {
      out.push({ value: (node as { value: unknown }).value });
      return out;
    }
    const column = node as { name?: string; table?: unknown };
    if (typeof column.name === "string" && column.table) out.push({ column: column.name });
    return out;
  }

  /* #1896: a link is found by its current OR its staged digest, so the fake
     reads `and` and `or` with their brackets, `and` binding tighter, as SQL
     does. Still only the comparisons below and nothing else. */
  function matches(row: Row, condition: unknown, keys: Map<string, string>): boolean {
    const stream = tokens(condition) as Array<{ op?: string; value?: unknown; column?: string; paren?: string }>;
    if (stream.length === 0) return true;
    let at = 0;
    const comparison = (): boolean => {
      const column = stream[at]?.column;
      if (column === undefined) throw new Error("the fake database cannot read this condition");
      const held = row[keys.get(column) ?? column];
      const operator = stream[at + 1]?.op ?? "";
      if (operator === "is null") { at += 2; return held === null || held === undefined; }
      if (operator === "is not null") { at += 2; return held !== null && held !== undefined; }
      const value = stream[at + 2]?.value;
      at += 3;
      if (operator === "=") return String(held) === String(value);
      if (operator === ">") return held instanceof Date && held.getTime() > new Date(value as string).getTime();
      if (operator === "<") return held instanceof Date && held.getTime() < new Date(value as string).getTime();
      if (operator === "<=") return held instanceof Date && held.getTime() <= new Date(value as string).getTime();
      throw new Error(`the fake database does not implement "${operator}"`);
    };
    const term = (): boolean => {
      if (stream[at]?.paren === "(") {
        at += 1;
        const verdict = disjunction();
        at += 1;
        return verdict;
      }
      return comparison();
    };
    const conjunction = (): boolean => {
      let verdict = term();
      while (stream[at]?.op === "and") {
        at += 1;
        const next = term();
        verdict = verdict && next;
      }
      return verdict;
    };
    const disjunction = (): boolean => {
      let verdict = conjunction();
      while (stream[at]?.op === "or") {
        at += 1;
        const next = conjunction();
        verdict = verdict || next;
      }
      return verdict;
    };
    return disjunction();
  }

  /** `select({ alias: column })` -> the row, narrowed to those columns. */
  function project(row: Row, selection: Record<string, unknown>, keys: Map<string, string>): Row {
    const out: Row = {};
    for (const [alias, column] of Object.entries(selection)) {
      const name = (column as { name?: string }).name;
      out[alias] = name ? row[keys.get(name) ?? name] : undefined;
    }
    return out;
  }

  /** The one aggregate this module asks for: ADR-0027 §8's hourly send count, one row per send. */
  function isSendCount(selection: Record<string, unknown>): boolean {
    return Object.keys(selection).length === 1 && "sends" in selection;
  }

  function select(selection: Record<string, unknown>) {
    let table: unknown;
    let condition: unknown = null;
    const builder = {
      from(from: unknown) { table = from; return builder; },
      leftJoin() { return builder; },
      where(where: unknown) { condition = where; return builder; },
      for() { return builder; },
      limit() { return builder; },
      orderBy() { return builder; },
      then(resolve: (value: Row[]) => unknown, reject?: (reason: unknown) => unknown) {
        try {
          const rows = rowsFor(table);
          const keys = columnKeys(table as Record<string, { name?: string }>);
          const found = rows.filter((row) => condition === null || matches(row, condition, keys));
          if (isSendCount(selection)) {
            const sends = found.length;
            return Promise.resolve([{ sends }]).then(resolve, reject);
          }
          return Promise.resolve(found.map((row) => project(row, selection, keys))).then(resolve, reject);
        } catch (error) {
          return Promise.resolve().then(() => { throw error; }).then(resolve, reject);
        }
      },
    };
    return builder;
  }

  function insert(table: unknown) {
    return {
      values(value: Row) {
        const row: Row = {
          id: `row-${store.nextId += 1}`,
          createdAt: new Date(),
          consumedAt: null,
          outcome: null,
          decidedAt: null,
          sendCount: 0,
          lastSentAt: null,
          /* The column's default (#1896): no resend has staged a link yet. */
          stagedTokenHash: null,
          ...value,
        };
        rowsFor(table).push(row);
        const keys = columnKeys(table as Record<string, { name?: string }>);
        return {
          returning(selection: Record<string, unknown>) {
            return Promise.resolve([project(row, selection, keys)]);
          },
          then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
            return Promise.resolve().then(resolve, reject);
          },
        };
      },
    };
  }

  function update(table: unknown) {
    let values: Row = {};
    let condition: unknown = null;
    /** Every SQL-valued `set` in this module is "the column plus one". */
    const applied = (row: Row) => {
      for (const [key, value] of Object.entries(values)) {
        row[key] = value && typeof value === "object" && value.constructor?.name === "SQL"
          ? Number(row[key] ?? 0) + 1
          : value;
      }
    };
    const run = () => {
      const keys = columnKeys(table as Record<string, { name?: string }>);
      const touched = rowsFor(table).filter((row) => condition === null || matches(row, condition, keys));
      touched.forEach(applied);
      return { touched, keys };
    };
    const builder = {
      set(next: Row) { values = next; return builder; },
      where(where: unknown) { condition = where; return builder; },
      returning(selection: Record<string, unknown>) {
        const { touched, keys } = run();
        return Promise.resolve(touched.map((row) => project(row, selection, keys)));
      },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        try {
          run();
          return Promise.resolve([]).then(resolve, reject);
        } catch (error) {
          return Promise.resolve().then(() => { throw error; }).then(resolve, reject);
        }
      },
    };
    return builder;
  }

  /** The retention sweep: removes the matching approvals and, as the cascade does, their sends. */
  function remove(table: unknown) {
    let condition: unknown = null;
    const builder = {
      where(where: unknown) { condition = where; return builder; },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        try {
          const rows = rowsFor(table);
          const keys = columnKeys(table as Record<string, { name?: string }>);
          const gone = rows.filter((row) => condition === null || matches(row, condition, keys));
          for (const row of gone) rows.splice(rows.indexOf(row), 1);
          if (table === schema.signInApprovals) {
            const ids = new Set(gone.map((row) => row.id));
            for (let at = store.sends.length - 1; at >= 0; at -= 1) {
              if (ids.has(store.sends[at].approvalId)) store.sends.splice(at, 1);
            }
          }
          return Promise.resolve([]).then(resolve, reject);
        } catch (error) {
          return Promise.resolve().then(() => { throw error; }).then(resolve, reject);
        }
      },
    };
    return builder;
  }

  const db = {
    select,
    insert,
    update,
    delete: remove,
    /* One process, one store: a transaction here is the rules running in
       order. Rollback is PostgreSQL's to prove, and the integration suite's
       to check. */
    transaction: (body: (executor: unknown) => unknown) => Promise.resolve(body(db)),
    /* The only raw statement the module runs is the per-user address lock
       (#1869); one process has nobody to wait for. */
    execute: () => Promise.resolve([]),
  };
  return { getDb: () => db };
});

const {
  APPROVAL_RESEND_INTERVAL_MS,
  APPROVAL_SENDS_PER_HOUR,
  SIGN_IN_APPROVAL_TTL_MS,
  collectSignInApproval,
  decideSignInApproval,
  describeClientAddress,
  deviceInWords,
  isPrivateAddress,
  normalizeAddress,
  readSignInApproval,
  resendSignInApproval,
  secondFactorConfigured,
  startSignInApproval,
  readDeniedSignInNotice,
} = await import("@/server/sign-in-approvals");
const { sendBoundedMail } = await import("@/server/invitations/send");

const USER = "22222222-2222-4222-8222-222222222222";
const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36";

/** Every mail this run put on the wire, in order. */
let posted: Array<{ to: string; subject: string; text: string }>;

/** The token out of the newest mail -- the only place it ever exists. */
function tokenFromLatestMail(): string {
  const link = /\/approve\/([^\s)]+)/u.exec(posted[posted.length - 1].text);
  if (!link) throw new Error("the approval mail carried no link");
  return decodeURIComponent(link[1]);
}

const mailer = {
  async sendEmail(notification: { to: string; subject: string; text: string }) {
    posted.push({ to: notification.to, subject: notification.subject, text: notification.text });
  },
};

/** Moves the module's own clock as well as the `now` a caller passes in. */
function at(from: Date, offsetMs = 0): Date {
  const moment = new Date(from.getTime() + offsetMs);
  vi.setSystemTime(moment);
  return moment;
}

const NINE = new Date("2026-09-18T09:00:00.000Z");
/** The version of the password the store holds: what a sign-in proved and passes on. */
const PASSWORD_SET = new Date(0);

beforeEach(() => {
  /* Every deadline in this module is measured against the process clock, so
     the tests hold it still rather than writing expiries relative to whenever
     the suite happens to run. */
  vi.useFakeTimers();
  vi.setSystemTime(NINE);
  store.approvals.length = 0;
  store.sends.length = 0;
  store.credentials.length = 0;
  store.users.length = 0;
  store.audit.length = 0;
  posted = [];
  sendHook.throwAfterSend = null;
  process.env.APP_URL = APP_URL;
  store.users.push({
    id: USER,
    emailEnc: new MetadataCipher(testKey).encryptText("users.email", USER, "priya@example.invalid"),
    displayName: "Priya Shah",
  });
  /* password_changed_at is NOT NULL in the schema: a password set long before
     any approval here, so a refusal marks it (#1881). */
  store.credentials.push({ userId: USER, failedAttemptCount: 0, lockedUntil: null, passwordChangedAt: new Date(0) });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("describeClientAddress (owner ruling, 2026-09-18)", () => {
  it("tells a private address as a place, not as a number", () => {
    for (const address of ["192.168.1.24", "10.0.0.5", "172.16.4.9", "172.31.255.1", "127.0.0.1", "169.254.1.1"]) {
      expect(describeClientAddress(address), address).toBe("your home network");
    }
  });

  it("reads IPv6 loopback, unique-local and link-local the same way", () => {
    for (const address of ["::1", "fd00::1", "fc00::abcd", "fe80::1%eth0", "FD12:3456::9"]) {
      expect(describeClientAddress(address), address).toBe("your home network");
    }
  });

  it("unwraps an IPv4-mapped IPv6 address before judging it", () => {
    /* What a dual-stack Node server reports for a plain IPv4 client. Read as
       "some IPv6 address" it would tell somebody at home they were elsewhere. */
    expect(describeClientAddress("::ffff:192.168.1.5")).toBe("your home network");
    expect(describeClientAddress("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(normalizeAddress("::ffff:203.0.113.9")).toBe("203.0.113.9");
  });

  it("shows a public address as it is, and never invents one", () => {
    expect(describeClientAddress("203.0.113.9")).toBe("203.0.113.9");
    expect(describeClientAddress("2001:db8::1")).toBe("2001:db8::1");
    /* 100.64/10 is carrier-grade NAT: somebody else's network, not this one's. */
    expect(describeClientAddress("100.64.0.1")).toBe("100.64.0.1");
    expect(isPrivateAddress("100.64.0.1")).toBe(false);
  });

  it("says so plainly when there is no address to show", () => {
    expect(describeClientAddress(null)).toBe("an address Orbit could not read");
    expect(describeClientAddress("")).toBe("an address Orbit could not read");
    expect(describeClientAddress("   ")).toBe("an address Orbit could not read");
  });

  it("joins the device pair in words, for a plain-ASCII mail", () => {
    expect(deviceInWords(CHROME)).toBe("Chrome on Linux");
    expect(deviceInWords(null)).toBe("unknown device");
  });
});

describe("secondFactorConfigured (ADR-0027 §2, the sending row since #1629)", () => {
  const smtp = { SMTP_HOST: process.env.SMTP_HOST, SMTP_USER: process.env.SMTP_USER, SMTP_PASSWORD: process.env.SMTP_PASSWORD };
  afterEach(() => {
    sending.sendingConfigured.mockReset();
    sending.sendingConfigured.mockImplementation(sending.real);
    for (const [name, value] of Object.entries(smtp)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("is off with no sending set up, and on once it is", async () => {
    sending.sendingConfigured.mockResolvedValue(false);
    expect(await secondFactorConfigured()).toBe(false);

    sending.sendingConfigured.mockResolvedValue(true);
    expect(await secondFactorConfigured()).toBe(true);
  });

  it("is off with no sending set up, however complete the retired SMTP_* lines are", async () => {
    sending.sendingConfigured.mockResolvedValue(false);
    process.env.SMTP_HOST = "smtp.example.invalid";
    process.env.SMTP_USER = "orbit";
    process.env.SMTP_PASSWORD = "not-a-real-password";
    expect(await secondFactorConfigured()).toBe(false);
  });

  it("fails closed, rather than going off, when the sending setting cannot be read (S-data3-1)", async () => {
    const cause = new Error("connection reset");
    sending.sendingConfigured.mockRejectedValue(cause);

    const error = await secondFactorConfigured().then(
      () => { throw new Error("secondFactorConfigured resolved; it must reject when the read fails"); },
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AuthError);
    const refusal = error as AuthError;
    expect(refusal.code).toBe("sign_in_unavailable");
    expect(refusal.status).toBe(503);
    expect(refusal.cause).toBe(cause);
    expect(refusal.message).not.toContain("connection reset");
  });
});

describe("a pending sign-in, from the password to the session (ADR-0027 §4-§6)", () => {
  it("mails one link, tells the waiting tab nothing about the address, and lasts ten minutes", async () => {
    const now = NINE;
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "192.168.1.24" }, { credentialVersion: PASSWORD_SET, mailer, now });

    expect(pending.sendError).toBeNull();
    expect(pending.limited).toBe(false);
    expect(pending.expiresAt.getTime() - now.getTime()).toBe(SIGN_IN_APPROVAL_TTL_MS);
    expect(pending.canResendAt.getTime() - now.getTime()).toBe(APPROVAL_RESEND_INTERVAL_MS);

    expect(posted).toHaveLength(1);
    expect(posted[0].to).toBe("priya@example.invalid");
    expect(posted[0].subject).toBe("Approve your Orbit sign-in");
    /* The four bullets ADR-0027 §5 puts before the link, in its order. */
    expect(posted[0].text).toContain("- Orbit at orbit.example.invalid");
    expect(posted[0].text).toContain("- Chrome on Linux");
    expect(posted[0].text).toContain("- From your home network");
    expect(posted[0].text).toContain("- 18 Sep 2026 at 09:00 UTC");

    /* Only the digests reach the table: neither secret is stored. */
    const token = tokenFromLatestMail();
    expect(store.approvals).toHaveLength(1);
    expect(JSON.stringify(store.approvals[0])).not.toContain(token);
    expect(JSON.stringify(store.approvals[0])).not.toContain(pending.claim);
  });

  it("writes the pending row before the mail is sent, so a crash before the send leaves a row to expire rather than a dead link (#1151 A1-R1)", async () => {
    let rowExistedBeforeSend = false;
    const orderedMailer = {
      async sendEmail(notification: { to: string; subject: string; text: string }) {
        // The row must already exist, unsent, by the time the provider is
        // asked to send -- that is the whole of the fix: a crash right here
        // leaves a harmless, unsent row rather than a mailed link nothing in
        // the database can resolve.
        rowExistedBeforeSend = store.approvals.length === 1
          && store.approvals[0].sendCount === 0
          && store.approvals[0].lastSentAt === null;
        posted.push({ to: notification.to, subject: notification.subject, text: notification.text });
      },
    };

    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer: orderedMailer });

    expect(rowExistedBeforeSend).toBe(true);
    // The outcome still lands once the send completes.
    expect(store.approvals[0].sendCount).toBe(1);
    expect(store.approvals[0].lastSentAt).not.toBeNull();
  });

  it("reports a mail that cannot go as one bounded word, never the provider's message, and still opens the approval", async () => {
    const failing = { async sendEmail() { throw new Error("relay mail.invalid said: bad password for ada"); } };
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "203.0.113.9" }, { credentialVersion: PASSWORD_SET, mailer: failing });
    expect(["smtp_unconfigured", "smtp_unavailable", "smtp_rejected", "unknown"]).toContain(pending.sendError);
    expect(JSON.stringify(pending)).not.toContain("mail.invalid");
    // The row exists, so the waiting tab can still be answered and a resend can follow.
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "waiting" });
  });

  it("holds the tab until somebody presses Approve, then hands it one session", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "203.0.113.9" }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();

    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "waiting" });

    expect(await decideSignInApproval(token, "approved")).toEqual({ recorded: true });
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "approved", userId: USER });
    /* Spent: a second tab sharing the cookie gets nothing, so one approval is
       one session and never two. */
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "unknown" });
  });

  it("un-spends the approval when minting the session fails, rather than stranding it (#1151 SR1-R7)", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "203.0.113.9" }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();
    await decideSignInApproval(token, "approved");

    const mintFailure = new Error("session insert unavailable");
    await expect(collectSignInApproval(pending.claim, async () => { throw mintFailure; }))
      .rejects.toThrow(mintFailure);
    // A crash here used to be permanent: consumedAt was already set, the
    // claim is single-use and the mailed link already spent, with nothing
    // left to retry against. It must come back open instead.
    expect(store.approvals[0].consumedAt).toBeNull();

    // The next poll -- this time minting succeeds -- gets the session.
    const minted = { token: "session-token", expiresAt: new Date(NINE.getTime() + 60_000) };
    await expect(collectSignInApproval(pending.claim, async () => minted))
      .resolves.toEqual({ state: "approved", userId: USER, session: minted });
    // Spent for good this time: a third attempt gets nothing.
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "unknown" });
  });

  it("hands the tab the change-password refusal for a marked password, leaving the approval spent (#1881)", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "203.0.113.9" }, { credentialVersion: PASSWORD_SET, mailer });
    await decideSignInApproval(tokenFromLatestMail(), "approved");

    const marked = new PasswordChangeRequiredError(USER, new Date(NINE.getTime() - 60_000));
    const answer = await collectSignInApproval(pending.claim, async () => { throw marked; });
    expect(answer).toEqual({ state: "password_change_required", refusal: marked });
    /* Spent, not un-spent: the email factor is passed, so a second poll gets
       nothing and the change-password hold is the only thing issued. */
    expect(store.approvals[0].consumedAt).not.toBeNull();
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "unknown" });
  });

  it("names the instance's host on the approval card, and none when APP_URL is missing or unreadable", async () => {
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "203.0.113.9" }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();
    expect((await readSignInApproval(token, { APP_URL: "https://orbit.example/path" }))?.instance).toBe("orbit.example");
    expect((await readSignInApproval(token, { APP_URL: "not a url" }))?.instance).toBe("");
    expect((await readSignInApproval(token, {}))?.instance).toBe("");
  });

  it("answers an account disabled mid-collection as unknown, not as a human denial, and leaves the same trail a refusal does (#1151 F12, S2)", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "203.0.113.9" }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();
    await decideSignInApproval(token, "approved");

    const disabled = new AuthError("account_disabled", "This account has been disabled", 403);
    await expect(collectSignInApproval(pending.claim, async () => { throw disabled; }))
      .resolves.toEqual({ state: "unknown" });

    // The approval stays spent -- re-enabling the account must not let the
    // old emailed link sign in with no new approval asked for.
    expect(store.approvals[0].consumedAt).not.toBeNull();
    // And it leaves the same marks a real refusal leaves, so the attempt is
    // visible in the log and costs what a wrong password costs.
    expect(store.audit.map((row) => row.action)).toContain("sign_in_refused");
    expect(store.credentials[0].failedAttemptCount).toBe(1);

    // A later poll finds the approval already spent, exactly as it would
    // for any other collected approval -- not stuck repeating the race.
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "unknown" });
  });

  it("gives nothing to anyone but the browser that typed the password", async () => {
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "203.0.113.9" }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();
    await decideSignInApproval(token, "approved");

    /* Whoever read the mail holds the token and can approve with it. They
       still cannot collect: the claim never left the waiting tab. */
    expect(await collectSignInApproval(token)).toEqual({ state: "unknown" });
    expect(await collectSignInApproval("")).toEqual({ state: "unknown" });
    expect(await collectSignInApproval("a-claim-nobody-issued")).toEqual({ state: "unknown" });
  });

  it("refuses an approval after ten minutes, and tells the tab nothing else", async () => {
    const now = NINE;
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now });
    const token = tokenFromLatestMail();

    at(now, SIGN_IN_APPROVAL_TTL_MS + 1);

    expect(await decideSignInApproval(token, "approved")).toEqual({ recorded: false });
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "unknown" });
    expect((await readSignInApproval(token))?.state).toBe("lapsed");
  });

  it("records the first press and no other", async () => {
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();

    expect(await decideSignInApproval(token, "approved")).toEqual({ recorded: true });
    /* A second reader of the same forwarded link cannot turn an approval into
       a refusal, or the other way round. */
    expect(await decideSignInApproval(token, "denied")).toEqual({ recorded: false });
    expect(store.approvals[0].outcome).toBe("approved");
  });

  it("answers an unknown token with nothing at all", async () => {
    expect(await readSignInApproval("a-token-nobody-issued")).toBeNull();
    expect(await readSignInApproval("")).toBeNull();
    expect(await decideSignInApproval("a-token-nobody-issued", "approved")).toEqual({ recorded: false });
  });

  it("shows the request without deciding it, because mail scanners follow links", async () => {
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: "192.168.1.24" }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();

    const view = await readSignInApproval(token);
    expect(view).toMatchObject({
      instance: "orbit.example.invalid",
      device: "Chrome on Linux",
      where: "your home network",
      state: "open",
    });
    /* Read twice, changed neither time. */
    expect((await readSignInApproval(token))?.state).toBe("open");
    expect(store.approvals[0].outcome).toBeNull();
    expect(store.approvals[0].consumedAt).toBeNull();
  });
});

describe("a refusal (ADR-0027 §8 and consequences)", () => {
  it("revokes the sign-in, counts as a failed attempt, and leaves a notice", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer });
    const token = tokenFromLatestMail();

    expect(await decideSignInApproval(token, "denied")).toEqual({ recorded: true });
    expect(await collectSignInApproval(pending.claim)).toEqual({ state: "denied" });
    expect(store.credentials[0].failedAttemptCount).toBe(1);
    expect(store.audit.map((row) => row.action)).toContain("sign_in_refused");
  });

  it("locks the credential after enough refusals, the same way enough wrong passwords would (#1151 A1-F1)", async () => {
    /* An attacker who holds the correct password but keeps getting denied
       must be slowed down exactly as a wrong-password guesser is -- not just
       counted. Each send resets the clock well past the hourly mail limit so
       every refusal below reaches a fresh pending sign-in, which is the only
       thing the hourly cap bounds. */
    let now = NINE;
    for (let refusal = 0; refusal < 6; refusal += 1) {
      now = at(now, refusal === 0 ? 0 : 61 * 60 * 1000);
      const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now });
      const token = tokenFromLatestMail();
      await decideSignInApproval(token, "denied");
      void pending;
    }

    expect(store.credentials[0].failedAttemptCount).toBe(6);
    const lockedUntil = store.credentials[0].lockedUntil as Date | null;
    expect(lockedUntil).not.toBeNull();
    expect((lockedUntil as Date).getTime()).toBeGreaterThan(now.getTime());
  });

  it("marks the password, and showing the mark does not spend it (#1881)", async () => {
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer });
    await decideSignInApproval(tokenFromLatestMail(), "denied");

    const notice = await readDeniedSignInNotice(USER);
    expect(notice).not.toBeNull();
    expect(store.credentials[0].passwordChangeRequiredAt).toEqual(notice?.deniedAt);
    /* Security state, not a notice: only a saved password clears it. */
    expect(await readDeniedSignInNotice(USER)).toEqual(notice);
  });

  it("says nothing when nobody has refused anything", async () => {
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer });
    await decideSignInApproval(tokenFromLatestMail(), "approved");
    expect(await readDeniedSignInNotice(USER)).toBeNull();
  });
});

describe("a send is reserved before it is mailed (#1879 A-R2)", () => {
  /** A mailer that notes how many send rows existed at the moment it was called. */
  function watchingMailer(fail = false) {
    const seen: number[] = [];
    return {
      seen,
      async sendEmail(notification: { to: string; subject: string; text: string }) {
        seen.push(store.sends.length);
        /* A refusal the server numbered: the mail provably never left, which
           is the failure these #1879 cases were written about (#1896). */
        if (fail) throw Object.assign(new Error("smtp down"), { code: "EENVELOPE", responseCode: 550 });
        posted.push({ to: notification.to, subject: notification.subject, text: notification.text });
      },
    };
  }

  it("opening: the send row exists before the mailer is called", async () => {
    const watcher = watchingMailer();
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer: watcher, now: NINE });
    expect(watcher.seen).toEqual([1]);
    expect(store.sends).toHaveLength(1);
  });

  it("resending: the new send row exists before the mailer is called", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const watcher = watchingMailer();
    await resendSignInApproval(pending.claim, { mailer: watcher, now: at(NINE, APPROVAL_RESEND_INTERVAL_MS) });
    expect(watcher.seen).toEqual([2]);
    expect(store.sends).toHaveLength(2);
  });

  it("opening: a mail that fails still leaves its count row, and the approval's count, time and link stay unset", async () => {
    const result = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer: watchingMailer(true), now: NINE });
    expect(result.sendError).not.toBeNull();
    expect(store.sends).toHaveLength(1);
    expect(store.approvals[0].sendCount).toBe(0);
    expect(store.approvals[0].lastSentAt).toBeNull();
  });

  it("resending: a mail that fails still leaves its count row; the count, time and old link stay as they were", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const oldToken = tokenFromLatestMail();
    const before = { ...store.approvals[0] };

    const outcome = await resendSignInApproval(pending.claim, {
      mailer: watchingMailer(true),
      now: at(NINE, APPROVAL_RESEND_INTERVAL_MS),
    });
    expect(outcome).toMatchObject({ state: "sent" });
    expect((outcome as { sendError: unknown }).sendError).not.toBeNull();
    expect(store.sends).toHaveLength(2);
    expect(store.approvals[0].sendCount).toBe(before.sendCount);
    expect(store.approvals[0].lastSentAt).toEqual(before.lastSentAt);
    expect(store.approvals[0].tokenHash).toBe(before.tokenHash);
    expect((await readSignInApproval(oldToken))?.state).toBe("open");
  });

  it("a retry adds one row per attempt", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer: watchingMailer(true), now: NINE });
    expect(store.sends).toHaveLength(1);
    await resendSignInApproval(pending.claim, { mailer: watchingMailer(true), now: at(NINE, APPROVAL_RESEND_INTERVAL_MS) });
    expect(store.sends).toHaveLength(2);
    await resendSignInApproval(pending.claim, { mailer, now: at(NINE, 2 * APPROVAL_RESEND_INTERVAL_MS) });
    expect(store.sends).toHaveLength(3);
  });

  /* Ruling on #1879 (note 64435), point 2: stage then switch. The send time
     is written under the lock, the new link only once the mail is accepted. */
  it("resending: the send time is stamped and the old link still reads open while the mailer runs", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const oldToken = tokenFromLatestMail();
    const oldDigest = store.approvals[0].tokenHash;
    const now = at(NINE, APPROVAL_RESEND_INTERVAL_MS);
    /* Noted, not asserted, inside the mailer: a throw there would read as a
       failed send rather than a failed test. */
    const during: { lastSentAt?: unknown; tokenHash?: unknown; oldLink?: string | null } = {};
    const watcher = {
      async sendEmail(notification: { to: string; subject: string; text: string }) {
        during.lastSentAt = store.approvals[0].lastSentAt;
        during.tokenHash = store.approvals[0].tokenHash;
        during.oldLink = (await readSignInApproval(oldToken))?.state ?? null;
        posted.push({ to: notification.to, subject: notification.subject, text: notification.text });
      },
    };

    const outcome = await resendSignInApproval(pending.claim, { mailer: watcher, now });

    expect(outcome).toMatchObject({ state: "sent", sendError: null });
    expect(during.lastSentAt).toEqual(now);
    expect(during.tokenHash).toBe(oldDigest);
    expect(during.oldLink).toBe("open");
    /* Once the mail is in the post the link switches. */
    expect(await readSignInApproval(oldToken)).toBeNull();
    expect((await readSignInApproval(tokenFromLatestMail()))?.state).toBe("open");
  });

  it("a resend asked for while another is in the post answers too_soon", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const now = at(NINE, APPROVAL_RESEND_INTERVAL_MS);
    let inner: unknown;
    const watcher = {
      async sendEmail(notification: { to: string; subject: string; text: string }) {
        inner = await resendSignInApproval(pending.claim, { mailer, now });
        posted.push({ to: notification.to, subject: notification.subject, text: notification.text });
      },
    };

    const outcome = await resendSignInApproval(pending.claim, { mailer: watcher, now });

    expect(outcome).toMatchObject({ state: "sent", sendError: null });
    expect(inner).toMatchObject({ state: "too_soon" });
    /* The opening mail and one resend: the inner request sent nothing. */
    expect(posted).toHaveLength(2);
  });

  /* Ruling on #1879 (note 64435), point 1: the limit counts attempts. */
  it("five failed sends in an hour answer limited", async () => {
    const failing = watchingMailer(true);
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer: failing, now: NINE });
    expect(pending.sendError).not.toBeNull();
    for (let attempt = 1; attempt < APPROVAL_SENDS_PER_HOUR; attempt += 1) {
      const outcome = await resendSignInApproval(pending.claim, {
        mailer: failing,
        now: at(NINE, attempt * APPROVAL_RESEND_INTERVAL_MS),
      });
      expect(outcome.state, `attempt ${attempt + 1}`).toBe("sent");
    }
    expect(failing.seen).toHaveLength(APPROVAL_SENDS_PER_HOUR);

    const sixth = await resendSignInApproval(pending.claim, {
      mailer,
      now: at(NINE, APPROVAL_SENDS_PER_HOUR * APPROVAL_RESEND_INTERVAL_MS),
    });
    expect(sixth).toEqual({ state: "limited" });
    const opened = await startSignInApproval(
      USER,
      { userAgent: CHROME, clientAddress: null },
      { credentialVersion: PASSWORD_SET, mailer, now: at(NINE, (APPROVAL_SENDS_PER_HOUR + 1) * APPROVAL_RESEND_INTERVAL_MS) },
    );
    expect(opened.limited).toBe(true);
    expect(posted).toHaveLength(0);
  });
});

describe("send limits (ADR-0027 §8)", () => {
  it("refuses a resend inside the first minute and says when it will answer", async () => {
    const now = NINE;
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now });

    const tooSoon = await resendSignInApproval(pending.claim, {
      mailer,
      now: at(now, APPROVAL_RESEND_INTERVAL_MS - 1),
    });
    expect(tooSoon.state).toBe("too_soon");
    expect(posted).toHaveLength(1);
  });

  it("replaces the link rather than adding a second one", async () => {
    const now = NINE;
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now });
    const first = tokenFromLatestMail();

    const again = await resendSignInApproval(pending.claim, {
      mailer,
      now: at(now, APPROVAL_RESEND_INTERVAL_MS),
    });
    expect(again.state).toBe("sent");
    const second = tokenFromLatestMail();
    expect(second).not.toBe(first);

    /* One live link per pending sign-in: the superseded one is simply not
       there any more, and says the same nothing an invented token says. */
    expect(await readSignInApproval(first)).toBeNull();
    expect((await readSignInApproval(second))?.state).toBe("open");
  });

  it("stops at five sends an hour, and the answer is to read the mail already sent", async () => {
    const start = NINE;
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: start });

    for (let send = 1; send < APPROVAL_SENDS_PER_HOUR; send += 1) {
      const outcome = await resendSignInApproval(pending.claim, {
        mailer,
        now: at(start, send * APPROVAL_RESEND_INTERVAL_MS),
      });
      expect(outcome.state, `send ${send + 1}`).toBe("sent");
    }
    expect(posted).toHaveLength(APPROVAL_SENDS_PER_HOUR);

    const limited = await resendSignInApproval(pending.claim, {
      mailer,
      now: at(start, APPROVAL_SENDS_PER_HOUR * APPROVAL_RESEND_INTERVAL_MS),
    });
    expect(limited).toEqual({ state: "limited" });
    expect(posted).toHaveLength(APPROVAL_SENDS_PER_HOUR);
  });

  it("opens a pending sign-in without a mail once the account is at its limit", async () => {
    const start = NINE;
    const first = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: start });
    for (let send = 1; send < APPROVAL_SENDS_PER_HOUR; send += 1) {
      await resendSignInApproval(first.claim, { mailer, now: at(start, send * APPROVAL_RESEND_INTERVAL_MS) });
    }

    /* A sixth attempt in the hour still gets a pending sign-in of its own --
       it must not fall through into a session -- but nothing is posted, and
       the card is told to read the mail that already went. */
    const next = await startSignInApproval(
      USER,
      { userAgent: CHROME, clientAddress: null },
      { credentialVersion: PASSWORD_SET, mailer, now: at(start, 10 * 60 * 1000) },
    );
    expect(next.limited).toBe(true);
    expect(posted).toHaveLength(APPROVAL_SENDS_PER_HOUR);
    expect(await collectSignInApproval(next.claim)).toEqual({ state: "waiting" });
  });

  it("forgets a send once its hour has passed", async () => {
    const start = NINE;
    const first = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: start });
    for (let send = 1; send < APPROVAL_SENDS_PER_HOUR; send += 1) {
      await resendSignInApproval(first.claim, { mailer, now: at(start, send * APPROVAL_RESEND_INTERVAL_MS) });
    }

    /* Past the hour measured from the LAST send, which is what sendsInWindow
       counts from -- see its own note for why it rounds that way. */
    const later = at(start, 70 * 60 * 1000);
    const fresh = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: later });
    expect(fresh.limited).toBe(false);
    expect(posted).toHaveLength(APPROVAL_SENDS_PER_HOUR + 1);
  });

  it("refuses to resend for a sign-in that has already been answered", async () => {
    const start = NINE;
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: start });
    await decideSignInApproval(tokenFromLatestMail(), "denied");

    const outcome = await resendSignInApproval(pending.claim, {
      mailer,
      now: at(start, APPROVAL_RESEND_INTERVAL_MS),
    });
    expect(outcome).toEqual({ state: "unknown" });
  });
});

/*
 * Ruling on #1896 (note 65074): a resend stages its link, and the row honours
 * the current link and the staged one until the outcome is known. A confirmed
 * send promotes staged to current; a failure the mailer can prove never left
 * clears staged and puts the send time back; anything else is maybe
 * delivered, and both links keep working.
 */
describe("a maybe-delivered resend keeps both links (#1896)", () => {
  /** nodemailer's shape for a failure: an Error carrying `code` and/or `responseCode`. */
  function smtpFailure(fields: { code?: string; responseCode?: number }): Error {
    return Object.assign(new Error("provider failure"), fields);
  }

  /** The approval token in one mail's text. */
  function linkIn(text: string): string {
    const link = /\/approve\/([^\s)]+)/u.exec(text);
    if (!link) throw new Error("the approval mail carried no link");
    return decodeURIComponent(link[1]);
  }

  /** How each link reads now: its state, or null for a link nothing resolves. */
  async function reads(...tokens: string[]): Promise<Array<string | null>> {
    const states: Array<string | null> = [];
    for (const token of tokens) states.push((await readSignInApproval(token))?.state ?? null);
    return states;
  }

  /**
   * A mailer that settles as told, noting the link it was handed and how the
   * links read while it ran. Noted, not asserted, inside the mailer: a throw
   * there would read as a failed send rather than a failed test.
   */
  function outcomeMailer(settle: "delivered" | Error, watch: string[] = []) {
    const seen = { tokens: [] as string[], during: [] as Array<Array<string | null>> };
    return {
      seen,
      async sendEmail(notification: { to: string; subject: string; text: string }) {
        const token = linkIn(notification.text);
        seen.tokens.push(token);
        seen.during.push(await reads(...watch, token));
        if (settle !== "delivered") throw settle;
        posted.push({ to: notification.to, subject: notification.subject, text: notification.text });
      },
    };
  }

  /** An opened sign-in and a resend a minute on whose mail timed out: two links. */
  async function timedOutResend() {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const first = tokenFromLatestMail();
    const resentAt = at(NINE, APPROVAL_RESEND_INTERVAL_MS);
    const timeout = outcomeMailer(smtpFailure({ code: "ETIMEDOUT" }), [first]);
    const outcome = await resendSignInApproval(pending.claim, { mailer: timeout, now: resentAt });
    return { pending, first, second: timeout.seen.tokens[0], resentAt, outcome, timeout };
  }

  it("1. confirmed: both links resolve in flight; after, the new link approves, the old is unknown, nothing is staged, the count rose", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const oldToken = tokenFromLatestMail();
    const countBefore = store.approvals[0].sendCount as number;
    const delivering = outcomeMailer("delivered", [oldToken]);

    const outcome = await resendSignInApproval(pending.claim, { mailer: delivering, now: at(NINE, APPROVAL_RESEND_INTERVAL_MS) });
    const newToken = delivering.seen.tokens[0];

    expect(outcome).toMatchObject({ state: "sent", sendError: null });
    /* Staged under the lock before the mail went (ruling point 3). */
    expect(delivering.seen.during[0]).toEqual(["open", "open"]);
    expect(await readSignInApproval(oldToken)).toBeNull();
    expect(store.approvals[0].stagedTokenHash).toBeNull();
    expect(store.approvals[0].sendCount).toBe(countBefore + 1);
    expect(await decideSignInApproval(newToken, "approved")).toEqual({ recorded: true });
    expect(store.approvals[0].outcome).toBe("approved");
  });

  it.each([
    ["EENVELOPE", { code: "EENVELOPE" }],
    ["responseCode 550", { responseCode: 550 }],
  ])("2. refused (%s): the old link still works, the new one is unknown, nothing staged, send time restored, count row kept", async (_label, fields) => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const oldToken = tokenFromLatestMail();
    const lastSentBefore = store.approvals[0].lastSentAt;
    const refusing = outcomeMailer(smtpFailure(fields), [oldToken]);

    const outcome = await resendSignInApproval(pending.claim, { mailer: refusing, now: at(NINE, APPROVAL_RESEND_INTERVAL_MS) });
    const newToken = refusing.seen.tokens[0];

    expect(outcome).toMatchObject({ state: "sent" });
    expect((outcome as { sendError: unknown }).sendError).not.toBeNull();
    expect(refusing.seen.during[0]).toEqual(["open", "open"]);
    expect(await reads(oldToken, newToken)).toEqual(["open", null]);
    expect(store.approvals[0].stagedTokenHash).toBeNull();
    expect(store.approvals[0].lastSentAt).toEqual(lastSentBefore);
    expect(store.sends).toHaveLength(2);
  });

  it("3. timed out: both links read the same pending sign-in, the send time is the resend's, and the count row stays", async () => {
    const { pending, first, second, resentAt, outcome, timeout } = await timedOutResend();

    expect(outcome).toMatchObject({ state: "sent" });
    expect((outcome as { sendError: unknown }).sendError).not.toBeNull();
    expect(timeout.seen.during[0]).toEqual(["open", "open"]);
    expect(await reads(first, second)).toEqual(["open", "open"]);
    expect(await readSignInApproval(second)).toEqual(await readSignInApproval(first));
    expect(store.approvals).toHaveLength(1);
    expect(store.approvals[0].lastSentAt).toEqual(resentAt);
    expect(store.sends).toHaveLength(2);
    /* A mail may be arriving, so the minute runs from this resend. */
    expect(await resendSignInApproval(pending.claim, { mailer, now: resentAt })).toMatchObject({ state: "too_soon" });
  });

  it("4a. timed out, then approved through the new link: the old link reads decided and approves nothing", async () => {
    const { first, second } = await timedOutResend();

    expect(await decideSignInApproval(second, "approved")).toEqual({ recorded: true });
    expect(store.approvals[0].outcome).toBe("approved");
    expect(await reads(first)).toEqual(["approved"]);
    expect(await decideSignInApproval(first, "approved")).toEqual({ recorded: false });
  });

  it("4b. timed out, then approved through the old link: the new link reads decided and approves nothing", async () => {
    const { first, second } = await timedOutResend();

    expect(await decideSignInApproval(first, "approved")).toEqual({ recorded: true });
    expect(await reads(second)).toEqual(["approved"]);
    expect(await decideSignInApproval(second, "approved")).toEqual({ recorded: false });
  });

  it.each(["new", "old"] as const)("5. timed out, then refused through the %s link: the row is spent and the other link is refused", async (which) => {
    const { first, second } = await timedOutResend();
    const [used, other] = which === "new" ? [second, first] : [first, second];

    expect(await decideSignInApproval(used, "denied")).toEqual({ recorded: true });
    expect(store.approvals[0].consumedAt).not.toBeNull();
    expect(await reads(other)).toEqual(["denied"]);
    expect(await decideSignInApproval(other, "approved")).toEqual({ recorded: false });
    expect(store.approvals[0].outcome).toBe("denied");
  });

  it("6. timed out, then a confirmed resend a minute on: only the third link works, and never more than two resolve", async () => {
    const { pending, first, second, resentAt } = await timedOutResend();
    const resolving = async (tokens: string[]) => (await reads(...tokens)).filter((state) => state !== null).length;
    expect(await resolving([first, second])).toBe(2);
    const delivering = outcomeMailer("delivered", [first, second]);

    const outcome = await resendSignInApproval(pending.claim, { mailer: delivering, now: at(resentAt, APPROVAL_RESEND_INTERVAL_MS) });
    const third = delivering.seen.tokens[0];

    expect(outcome).toMatchObject({ state: "sent", sendError: null });
    /* In flight: the current link and the newest staged one; the older staged one is replaced. */
    expect(delivering.seen.during[0]).toEqual(["open", null, "open"]);
    expect(delivering.seen.during[0].filter((state) => state !== null).length).toBeLessThanOrEqual(2);
    expect(await reads(first, second, third)).toEqual([null, null, "open"]);
    expect(store.approvals[0].stagedTokenHash).toBeNull();
  });

  it("7. timed out twice a minute apart: the first (current) and third (staged) links work, the second does not", async () => {
    const { pending, first, second, resentAt } = await timedOutResend();
    const again = outcomeMailer(smtpFailure({ code: "ETIMEDOUT" }));

    await resendSignInApproval(pending.claim, { mailer: again, now: at(resentAt, APPROVAL_RESEND_INTERVAL_MS) });
    const third = again.seen.tokens[0];

    expect(await reads(first, second, third)).toEqual(["open", null, "open"]);
  });

  it("8. the mailing step throws: both links work, the send time is not put back, and the error propagates", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const first = tokenFromLatestMail();
    const resentAt = at(NINE, APPROVAL_RESEND_INTERVAL_MS);
    sendHook.throwAfterSend = new Error("after the send");

    await expect(resendSignInApproval(pending.claim, { mailer, now: resentAt })).rejects.toThrow("after the send");
    const second = tokenFromLatestMail();

    expect(second).not.toBe(first);
    expect(await reads(first, second)).toEqual(["open", "open"]);
    expect(store.approvals[0].lastSentAt).toEqual(resentAt);
  });

  it("9. expired with a staged digest: neither link is open or decides, and the sweep removes the row", async () => {
    const { first, second } = await timedOutResend();
    const expiresAt = store.approvals[0].expiresAt as Date;
    at(expiresAt, 1);

    expect(await reads(first, second)).toEqual(["lapsed", "lapsed"]);
    expect(await decideSignInApproval(first, "approved")).toEqual({ recorded: false });
    expect(await decideSignInApproval(second, "approved")).toEqual({ recorded: false });

    /* The sweep runs as a step of opening a sign-in, past the retention. */
    const swept = at(expiresAt, 91 * 24 * 60 * 60 * 1000);
    await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: swept });
    expect(store.approvals).toHaveLength(1);
    expect(await reads(first, second)).toEqual([null, null]);
  });

  describe("10. sendBoundedMail says whether the mail may have been delivered", () => {
    const mail = { subject: "A subject", text: "A body" };
    const failingWith = (error: unknown) => ({ async sendEmail() { throw error; } });

    it("smtp_unconfigured: no provider was reached", async () => {
      const outcome = await sendBoundedMail("priya@example.invalid", mail, null, NINE);
      expect(outcome.sendError).toBe("smtp_unconfigured");
      expect(outcome).toMatchObject({ maybeDelivered: false });
    });

    it.each([
      ["EAUTH", { code: "EAUTH" }],
      ["EENVELOPE", { code: "EENVELOPE" }],
      ["EMESSAGE", { code: "EMESSAGE" }],
      ["responseCode 421", { responseCode: 421 }],
      ["responseCode 450", { responseCode: 450 }],
      ["responseCode 550", { responseCode: 550 }],
      ["ECONNREFUSED", { code: "ECONNREFUSED" }],
      ["ENOTFOUND", { code: "ENOTFOUND" }],
      ["ENETUNREACH", { code: "ENETUNREACH" }],
      ["EHOSTUNREACH", { code: "EHOSTUNREACH" }],
    ])("%s: the provider answered, or was never reached -- not delivered", async (_label, fields) => {
      const outcome = await sendBoundedMail("priya@example.invalid", mail, failingWith(smtpFailure(fields)), NINE);
      expect(outcome.sendError).not.toBeNull();
      expect(outcome).toMatchObject({ maybeDelivered: false });
    });

    /* nodemailer 10 moves the system code to originalCode and sets code to ESOCKET or ECONNECTION (smtp-connection _formatError). */
    const nodemailerFailure = (code: "ESOCKET" | "ECONNECTION", originalCode: string, command: string): Error =>
      Object.assign(new Error(`connect ${originalCode}`), { code, originalCode, command });

    it.each(
      (["ECONNREFUSED", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH"] as const).flatMap((original) =>
        (["ECONNECTION", "ESOCKET"] as const).map((code) => [`${code} carrying ${original}`, code, original] as const),
      ),
    )("%s, as nodemailer shapes it: the connection never opened -- not delivered", async (_label, code, original) => {
      const outcome = await sendBoundedMail("priya@example.invalid", mail, failingWith(nodemailerFailure(code, original, "CONN")), NINE);
      expect(outcome.sendError).not.toBeNull();
      expect(outcome).toMatchObject({ maybeDelivered: false });
    });

    it.each([
      ["ESOCKET carrying ECONNRESET", nodemailerFailure("ESOCKET", "ECONNRESET", "CONN")],
      ["ESOCKET carrying ETIMEDOUT", nodemailerFailure("ESOCKET", "ETIMEDOUT", "CONN")],
      ["ETIMEDOUT during DATA", Object.assign(new Error("Socket timed out"), { code: "ETIMEDOUT", command: "DATA" })],
      ["ESOCKET carrying ETIMEDOUT during DATA", nodemailerFailure("ESOCKET", "ETIMEDOUT", "DATA")],
    ])("%s: the connection had opened -- maybe delivered", async (_label, error) => {
      const outcome = await sendBoundedMail("priya@example.invalid", mail, failingWith(error), NINE);
      expect(outcome.sendError).not.toBeNull();
      expect(outcome).toMatchObject({ maybeDelivered: true });
    });

    it("nodemailer itself refused by a closed local port: not delivered", async () => {
      vi.useRealTimers(); /* a real socket needs the real event loop; afterEach restores */
      const { createServer } = await import("node:net");
      const port = await new Promise<number>((resolve) => {
        const probe = createServer().listen(0, "127.0.0.1", () => {
          const { port: chosen } = probe.address() as { port: number };
          probe.close(() => resolve(chosen));
        });
      });
      const nodemailer = (await import("nodemailer")).default;
      const transporter = nodemailer.createTransport({ host: "127.0.0.1", port, connectionTimeout: 5000 });
      const refusing = {
        async sendEmail(n: { to: string; subject: string; text: string }) {
          try { await transporter.sendMail({ from: "orbit@example.invalid", ...n }); } finally { transporter.close(); }
        },
      };
      const outcome = await sendBoundedMail("priya@example.invalid", mail, refusing, NINE);
      expect(outcome.sendError).not.toBeNull();
      expect(outcome).toMatchObject({ maybeDelivered: false });
    });

    it.each([
      ["ETIMEDOUT", smtpFailure({ code: "ETIMEDOUT" })],
      ["ECONNRESET", smtpFailure({ code: "ECONNRESET" })],
      ["ECONNECTION", smtpFailure({ code: "ECONNECTION" })],
      ["ESOCKET", smtpFailure({ code: "ESOCKET" })],
      ["a bare Error", new Error("something")],
    ])("%s: silence is not a refusal -- maybe delivered", async (_label, error) => {
      const outcome = await sendBoundedMail("priya@example.invalid", mail, failingWith(error), NINE);
      expect(outcome.sendError).not.toBeNull();
      expect(outcome).toMatchObject({ maybeDelivered: true });
    });

    it("a resolved send: maybe delivered", async () => {
      const outcome = await sendBoundedMail("priya@example.invalid", mail, { async sendEmail() {} }, NINE);
      expect(outcome).toMatchObject({ sendError: null, maybeDelivered: true });
    });
  });

  it("11. #1898 guard: a row whose current digest changed between the lock and the switch is left alone by the success update", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const countBefore = store.approvals[0].sendCount;
    const noted: { staged?: unknown } = {};
    const rewriting = {
      async sendEmail(notification: { to: string; subject: string; text: string }) {
        noted.staged = store.approvals[0].stagedTokenHash;
        store.approvals[0].tokenHash = "rewritten-meanwhile";
        posted.push({ to: notification.to, subject: notification.subject, text: notification.text });
      },
    };

    await resendSignInApproval(pending.claim, { mailer: rewriting, now: at(NINE, APPROVAL_RESEND_INTERVAL_MS) });

    expect(typeof noted.staged).toBe("string");
    expect(store.approvals[0].tokenHash).toBe("rewritten-meanwhile");
    expect(store.approvals[0].stagedTokenHash).toBe(noted.staged);
    expect(store.approvals[0].sendCount).toBe(countBefore);
  });

  it("12. a resend asked for while another is in the post sends one mail and leaves exactly one staged digest", async () => {
    const pending = await startSignInApproval(USER, { userAgent: CHROME, clientAddress: null }, { credentialVersion: PASSWORD_SET, mailer, now: NINE });
    const first = tokenFromLatestMail();
    const now = at(NINE, APPROVAL_RESEND_INTERVAL_MS);
    let inner: unknown;
    let mailed = "";
    const timingOut = {
      async sendEmail(notification: { to: string; subject: string; text: string }) {
        mailed = linkIn(notification.text);
        inner = await resendSignInApproval(pending.claim, { mailer, now });
        throw smtpFailure({ code: "ETIMEDOUT" });
      },
    };

    await resendSignInApproval(pending.claim, { mailer: timingOut, now });

    expect(inner).toMatchObject({ state: "too_soon" });
    /* The opening mail only: the inner request sent nothing, the outer one timed out. */
    expect(posted).toHaveLength(1);
    expect(store.sends).toHaveLength(2);
    expect(typeof store.approvals[0].stagedTokenHash).toBe("string");
    expect(await reads(first, mailed)).toEqual(["open", "open"]);
  });
});
