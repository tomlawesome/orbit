import type { Page, Request, Response } from "@playwright/test";

/* How long a request may go unanswered: less than the limit of every test that
   asks, so the failure is normally this one, naming the request. A test already
   slow before it asks can still reach its own limit first. A ceiling, not a
   wait: an answer ends it at once. */
export const UNANSWERED = 60_000;

const words = (request: Request) => `${request.method()} ${new URL(request.url()).pathname}`;

/**
 * The answer to the next `name` request ("GET /api/workspace") the page
 * makes, checked to be a success (#2182). Call it BEFORE the act that causes
 * the request, await it after, then look for what the answer draws: a slow
 * server then costs time, not the expectation's own limit.
 *
 * Pass `refused` for a request that is meant to be turned away: the answer
 * must then have exactly that status.
 *
 * Only a request made after the call counts, so an earlier document's answer
 * still on its way is not taken for this one.
 */
export function answerTo(page: Page, name: string, refused?: number): Promise<Response> {
  const asked = new Set<Request>();
  const note = (request: Request) => {
    if (words(request) === name) asked.add(request);
  };
  page.on("request", note);
  const answer = page.waitForResponse((response) => asked.has(response.request()), { timeout: UNANSWERED })
    .catch((cause: Error) => {
      throw new Error(`${name}: ${asked.size ? "asked, but no answer came" : "the page never asked"}: ${cause.message}`, { cause });
    })
    .then((response) => {
      if (refused === undefined ? !response.ok() : response.status() !== refused) {
        throw new Error(`${name} answered HTTP ${response.status()}, not ${refused ?? "a success"}`);
      }
      return response;
    })
    .finally(() => page.off("request", note));
  /* A step that fails before the caller awaits this reports its own error. */
  answer.catch(() => {});
  return answer;
}
