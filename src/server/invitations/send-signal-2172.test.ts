import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { until } from "../../../scripts/test-wait.mjs";
import { sendBoundedMail } from "./send";

/**
 * A SEND WHOSE SIGNAL FIRES CLOSES ITS CONNECTION (#2172, ADR-0053 §2, "The
 * cut-off closes that send's connection").
 *
 * The 60-second cut-off of a reset mail is only a limit if the socket really
 * goes. These cases run the real transport against a mail server of the
 * test's own on a local socket (loopback only, nothing leaves the machine),
 * and read off the server whether its connection was closed, and what the
 * client had said by then.
 *
 * Where the server goes quiet: at the greeting, in the TLS handshake, after
 * EHLO, and in DATA. The certificate the server shows is made here, trusted
 * for the file by adding it to this process's own list of authorities; a
 * second one that is not trusted shows an untrusted certificate is still
 * refused when a signal is given.
 */

const state = vi.hoisted(() => ({ port: 0, security: "starttls" as "starttls" | "implicit_tls" }));

vi.mock("@/server/mail-in/sending-settings", async () => {
  const { getNotificationWorkerSettings } = await import("@/server/notification-worker");
  return {
    resolveSendingAccount: async () => ({ state: "ready", from: "sender@orbit.example", security: state.security }),
    configFor: (account: { security: "starttls" | "implicit_tls" }) => ({
      ...getNotificationWorkerSettings(),
      smtpSecurity: account.security,
      smtpUrl: `${account.security === "implicit_tls" ? "smtps" : "smtp"}://user:pass@localhost:${state.port}`,
    }),
    noteMailSent: async () => {},
  };
});

interface Pem { key: Buffer; cert: Buffer }

let trusted: Pem;
let untrusted: Pem;
let directory: string;
let originalAuthorities: string[];

function makeCertificate(name: string): Pem {
  const key = join(directory, `${name}.key`);
  const cert = join(directory, `${name}.crt`);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-subj", "/CN=localhost", "-days", "1", "-addext", "subjectAltName=DNS:localhost",
  ], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "orbit-send-signal-"));
  trusted = makeCertificate("trusted");
  untrusted = makeCertificate("untrusted");
  originalAuthorities = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...originalAuthorities, trusted.cert.toString()]);
});

afterAll(() => {
  tls.setDefaultCACertificates(originalAuthorities);
  rmSync(directory, { recursive: true, force: true });
});

type Quiet = "none" | "greeting" | "ehlo" | "handshake" | "ehlo-tls" | "data";

interface ServerOptions {
  security: "starttls" | "implicit_tls";
  quiet: Quiet;
  /** Offer STARTTLS in the plain EHLO answer (default true). */
  offerStartTls?: boolean;
  pem?: Pem;
}

/** A mail server of the test's own. `seen` says what happened to each connection. */
async function startServer(options: ServerOptions) {
  const { security, quiet, offerStartTls = true } = options;
  const pem = options.pem ?? trusted;
  const seen = { opened: 0, closed: 0, messages: 0, commands: [] as string[] };
  let goneQuiet!: () => void;
  const quietNow = new Promise<void>((resolve) => { goneQuiet = resolve; });

  const talk = (socket: net.Socket, secure: boolean, greet: boolean) => {
    let inData = false;
    let buffer = "";
    socket.on("error", () => {});
    if (greet) {
      if (quiet === "greeting") {
        socket.write("220-");
        goneQuiet();
        socket.resume();
        return;
      }
      socket.write("220 hello\r\n");
    }
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === ".") {
            if (quiet === "data") {
              goneQuiet();
              return;
            }
            inData = false;
            seen.messages += 1;
            socket.write("250 queued\r\n");
          }
          continue;
        }
        seen.commands.push(line.split(" ")[0].toUpperCase());
        if (/^EHLO/u.test(line)) {
          if ((quiet === "ehlo" && !secure) || (quiet === "ehlo-tls" && secure)) {
            socket.write("250-localhost\r\n");
            goneQuiet();
            return;
          }
          const starttls = !secure && offerStartTls && security === "starttls" ? "250 STARTTLS\r\n" : "250 SIZE 1000000\r\n";
          socket.write(secure ? "250-localhost\r\n250 AUTH PLAIN\r\n" : `250-localhost\r\n${starttls}`);
        } else if (line === "STARTTLS" && !offerStartTls) {
          socket.write("502 STARTTLS is not supported here\r\n");
        } else if (line === "STARTTLS") {
          socket.write("220 go ahead\r\n");
          socket.off("data", onData);
          if (quiet === "handshake") {
            goneQuiet();
            return;
          }
          const upgraded = new tls.TLSSocket(socket, { isServer: true, key: pem.key, cert: pem.cert });
          upgraded.on("error", () => {});
          talk(upgraded, true, false);
        } else if (/^AUTH/u.test(line)) {
          socket.write("235 ok\r\n");
        } else if (line === "DATA") {
          inData = true;
          socket.write("354 go\r\n");
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n");
        } else {
          socket.write("250 ok\r\n");
        }
      }
    };
    socket.on("data", onData);
  };

  const raw = net.createServer((socket) => {
    seen.opened += 1;
    socket.on("close", () => { seen.closed += 1; });
    socket.on("error", () => {});
    if (security === "implicit_tls") {
      if (quiet === "handshake") {
        socket.resume();
        goneQuiet();
        return;
      }
      const secured = new tls.TLSSocket(socket, { isServer: true, key: pem.key, cert: pem.cert });
      secured.on("error", () => {});
      secured.on("secure", () => talk(secured, true, true));
    } else {
      talk(socket, false, true);
    }
  });
  await new Promise<void>((resolve) => { raw.listen(0, "127.0.0.1", resolve); });
  state.port = (raw.address() as net.AddressInfo).port;
  state.security = security;
  return {
    seen,
    quietNow,
    stop: () => new Promise<void>((resolve) => { raw.close(() => resolve()); }),
  };
}

const MAIL = { subject: "A subject", text: "A body" };
const TO = "someone@orbit.example";

const uncaught: unknown[] = [];
const remember = (error: unknown) => { uncaught.push(error); };
beforeAll(() => { process.on("uncaughtException", remember); });
afterAll(() => { process.off("uncaughtException", remember); });

describe("a send whose signal fires", () => {
  const places: Array<[string, "starttls" | "implicit_tls", Quiet]> = [
    ["the greeting", "starttls", "greeting"],
    ["the greeting, under implicit TLS", "implicit_tls", "greeting"],
    ["EHLO", "starttls", "ehlo"],
    ["the TLS handshake after STARTTLS", "starttls", "handshake"],
    ["the TLS handshake, under implicit TLS", "implicit_tls", "handshake"],
    ["EHLO under TLS", "starttls", "ehlo-tls"],
    ["EHLO, under implicit TLS", "implicit_tls", "ehlo-tls"],
    ["DATA", "starttls", "data"],
    ["DATA, under implicit TLS", "implicit_tls", "data"],
  ];

  it.each(places)("closes its connection when it fires at %s, and the send ends as one that may have arrived", async (_label, security, quiet) => {
    const server = await startServer({ security, quiet });
    const controller = new AbortController();
    try {
      const sending = sendBoundedMail(TO, MAIL, undefined, new Date(), controller.signal);
      await server.quietNow;
      await until("the connection is open", () => server.seen.opened - server.seen.closed === 1);

      controller.abort();
      const outcome = await sending;

      await until("the server saw the connection close", () => server.seen.closed === 1);
      expect(outcome.sentAt).toBeNull();
      expect(outcome.maybeDelivered).toBe(true);
      expect(server.seen.messages).toBe(0);
    } finally {
      await server.stop();
    }
    expect(uncaught).toEqual([]);
  }, 30_000);

  it.each(["starttls", "implicit_tls"] as const)("does not even connect when it has already fired (%s)", async (security) => {
    const server = await startServer({ security, quiet: "none" });
    try {
      const outcome = await sendBoundedMail(TO, MAIL, undefined, new Date(), AbortSignal.abort());

      expect(outcome.sentAt).toBeNull();
      expect(outcome.sendError).not.toBeNull();
      expect(server.seen.opened).toBe(0);
      expect(server.seen.messages).toBe(0);
    } finally {
      await server.stop();
    }
    expect(uncaught).toEqual([]);
  }, 30_000);
});

describe("a send with a signal that has not fired, or with none", () => {
  it.each([
    ["starttls", true],
    ["starttls", false],
    ["implicit_tls", true],
    ["implicit_tls", false],
  ] as const)("still works (%s, signal given: %s) and leaves its connection to be closed in the ordinary way", async (security, withSignal) => {
    const server = await startServer({ security, quiet: "none" });
    const controller = new AbortController();
    try {
      const outcome = await sendBoundedMail(
        TO, MAIL, undefined, new Date(), withSignal ? controller.signal : undefined,
      );

      expect(outcome).toMatchObject({ sendError: null });
      expect(outcome.sentAt).not.toBeNull();
      expect(server.seen.messages).toBe(1);
      await until("the connection closed", () => server.seen.closed === 1);
    } finally {
      await server.stop();
    }
    expect(uncaught).toEqual([]);
  }, 30_000);
});

describe("a send with a signal keeps the transport's checks", () => {
  it.each(["starttls", "implicit_tls"] as const)("still refuses an untrusted certificate (%s): nothing is logged in to or sent", async (security) => {
    const server = await startServer({ security, quiet: "none", pem: untrusted });
    const controller = new AbortController();
    try {
      const outcome = await sendBoundedMail(TO, MAIL, undefined, new Date(), controller.signal);

      expect(outcome.sentAt).toBeNull();
      expect(outcome.sendError).not.toBeNull();
      expect(server.seen.messages).toBe(0);
      expect(server.seen.commands.filter((command) => ["AUTH", "MAIL", "RCPT", "DATA"].includes(command))).toEqual([]);
      await until("the connection closed", () => server.seen.closed === 1);
    } finally {
      await server.stop();
    }
  }, 30_000);

  it("refuses a server that does not offer STARTTLS where it is required, before any login or mail goes out in plain text", async () => {
    const server = await startServer({ security: "starttls", quiet: "none", offerStartTls: false });
    const controller = new AbortController();
    try {
      const outcome = await sendBoundedMail(TO, MAIL, undefined, new Date(), controller.signal);

      expect(outcome.sentAt).toBeNull();
      expect(outcome.sendError).not.toBeNull();
      expect(server.seen.messages).toBe(0);
      expect(server.seen.commands.filter((command) => ["AUTH", "MAIL", "RCPT", "DATA"].includes(command))).toEqual([]);
      await until("the connection closed", () => server.seen.closed === 1);
    } finally {
      await server.stop();
    }
  }, 30_000);

  it("a send refused at connect is provably not sent, with or without a signal, the same either way", async () => {
    const server = await startServer({ security: "starttls", quiet: "none" });
    await server.stop();

    const without = await sendBoundedMail(TO, MAIL);
    const withSignal = await sendBoundedMail(TO, MAIL, undefined, new Date(), new AbortController().signal);

    expect(without.maybeDelivered).toBe(false);
    expect({ ...withSignal }).toEqual({ ...without });
  }, 30_000);
});
