/* The adapter for the route handlers still in web/ (#735, #1326).
 *
 * What wraps a handler — the shared error envelope, the key gate, maintenance,
 * the session and CSRF — is the engine's, src/server/http/wrap.ts, and there
 * is one copy of it. This adds the `fixture` option those handlers use, and
 * goes when the last of them has moved.
 */
import { env } from "$env/dynamic/private";

import { api as engineApi, read as engineRead, write as engineWrite } from "orbit/server/http/wrap";

/**
 * True when the harness has asked for fixture data.
 *
 * The fidelity gate and `vite dev` set this so screens render known data with
 * no database behind them. It is READ-ONLY as far as the engine goes: a route
 * either answers from the fixture or answers from the engine, and never
 * half-and-half. Unset — which is every real deployment — it is simply false,
 * and no route changes its status code because of it (#735 criterion 1: a
 * route must never 404 merely because this is unset).
 *
 * A real deployment cannot reach this at all (#773). A production build that
 * finds ORBIT_FIXTURES set refuses to start, with
 * `validateStartupConfiguration` naming the `fixtures` setting as a blocking
 * problem — anything present and non-empty, including "0", because a reader
 * who set it meant something and guessing "off" for them is the guess worth
 * refusing. That check is the replacement for the composite entry (#450),
 * which kept /api on the engine whatever this app believed and went with the
 * cut (#735).
 *
 * Since #789 the same flag also bypasses the authentication gate in
 * `hooks.server.js`, so it is load-bearing in two places rather than one.
 *
 * @returns {boolean}
 */
export function fixturesRequested() {
  return env.ORBIT_FIXTURES === "1";
}

/** @typedef {import("@sveltejs/kit").RequestEvent} RequestEvent */
/** @typedef {import("orbit/lib/auth/session").AuthenticatedSession} AuthenticatedSession */
/** @typedef {(event: RequestEvent) => Response | Promise<Response>} Fixture */
/** @typedef {import("orbit/server/http/wrap").WrapOptions & { fixture?: Fixture }} Options */

/**
 * The engine's wrapped handler, given the harness for each request: under
 * ORBIT_FIXTURES=1 the route's fixture, or for a route that has none a
 * harness with no answer, which skips the key gate and runs the handler.
 *
 * @param {import("orbit/server/http/wrap").WrappedHandler} wrapped
 * @param {Fixture} [fixture]
 * @returns {(event: RequestEvent) => Promise<Response>}
 */
function withFixture(wrapped, fixture = undefined) {
  const answers = /** @type {Parameters<typeof wrapped>[1]} */ (fixture ?? (() => undefined));
  return (event) => wrapped(/** @type {any} */ (event), fixturesRequested() ? answers : undefined);
}

/**
 * Wraps a handler in the shared error envelope and the key gate.
 *
 * @param {(event: RequestEvent) => Promise<Response> | Response} handler
 * @param {Options} [options]
 */
export function api(handler, { fixture, ...options } = {}) {
  return withFixture(engineApi(/** @type {any} */ (handler), options), fixture);
}

/**
 * Wraps a write handler: maintenance, a session, and the CSRF pair, then the
 * handler with that session.
 *
 * @param {(event: RequestEvent, session: AuthenticatedSession) => Promise<Response> | Response} handler
 * @param {Options} [options]
 */
export function write(handler, { fixture, ...options } = {}) {
  return withFixture(engineWrite(/** @type {any} */ (handler), options), fixture);
}

/**
 * Wraps a read handler that needs a session but writes nothing.
 *
 * @param {(event: RequestEvent, session: AuthenticatedSession) => Promise<Response> | Response} handler
 * @param {Options} [options]
 */
export function read(handler, { fixture, ...options } = {}) {
  return withFixture(engineRead(/** @type {any} */ (handler), options), fixture);
}
