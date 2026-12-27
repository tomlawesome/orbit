/**
 * One call to the engine's API, in this process, through SvelteKit's
 * `event.fetch` (#1326, ADR-0035). It never throws: `answer` is the body of a
 * readable 200, and null for everything else, with status 0 when no answer
 * came at all. What went wrong stays with the engine, which logs its own
 * faults, so nothing of it can reach a page or an error.
 *
 * @param {typeof globalThis.fetch} fetch
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<{ status: number, answer: any }>}
 */
export async function askEngine(fetch, path, init) {
  try {
    const response = await fetch(path, init);
    const answer = response.status === 200 ? await response.json() : null;
    return { status: response.status, answer: typeof answer === "object" ? answer : null };
  } catch {
    return { status: 0, answer: null };
  }
}

/**
 * The error a load throws for a call it cannot do without: the error page. It
 * names the API path alone, never the page's address, which can hold a token.
 *
 * @param {string} path
 */
export function unanswered(path) {
  return new Error(`the engine gave no usable answer to ${path}`);
}
