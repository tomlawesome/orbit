// A bounded GET of a JSON reply, shared by the release-readiness check and the
// sidecar pin check (#1943): a time limit that covers the body, and a size cap
// counted as bytes arrive. No side effects on import.
export const FETCH_TIMEOUT_MS = 30 * 1000;
export const MAX_JSON_BYTES = 8 * 1024 * 1024;

export const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * GET a JSON body with a time limit that runs until the body is read and a size
 * cap counted as bytes arrive. `what` names the call in errors; the URL's query
 * and the headers are never in them. `onResponse(response)`, if given, sees the
 * reply before the status check; it may throw to word an HTTP failure itself or
 * keep a header. `text: true` returns the body as a string, not parsed (a job
 * trace, #2124). `redirect: "error"` refuses a redirect, so that a credential
 * in `headers` is never carried to another host; the default follows them.
 */
export async function fetchJson(url, headers, what, { timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_JSON_BYTES, onResponse, text = false, redirect } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = () => new Error(`${what} did not answer within ${timeoutMs / 1000}s`);
  const tooBig = () => new Error(`${what} sent more than the ${maxBytes}-byte cap`);
  // A stub or a stalled socket may ignore the signal, so every wait also races it.
  const limited = (promise) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(timedOut());
      const onAbort = () => reject(timedOut());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  const notJson = () => new Error(`${what} sent a body that is not JSON`);
  const isTimeout = (error) => error?.name === "TimeoutError" || error?.name === "AbortError";
  let response;
  try {
    response = await limited(fetch(url, { headers, signal, ...(redirect ? { redirect } : {}) }));
  } catch (error) {
    if (isTimeout(error) || signal.aborted) throw timedOut();
    throw new Error(`${what} could not be reached: ${errorText(error)}`);
  }
  onResponse?.(response);
  if (!response.ok) throw new Error(`${what} answered ${response.status}`);
  const declared = Number(response.headers?.get?.("content-length"));
  if (declared > maxBytes) throw new Error(`${what} sent ${declared} bytes, over the ${maxBytes}-byte cap`);
  if (!response.body || typeof response.body.getReader !== "function") {
    // No body stream (a stub that only parses): check the size after parsing.
    let body;
    try {
      body = await limited(text ? response.text() : response.json());
    } catch (error) {
      if (error instanceof SyntaxError) throw notJson();
      if (isTimeout(error) || signal.aborted || error?.message === timedOut().message) throw timedOut();
      throw new Error(`${what} could not be read: ${errorText(error)}`);
    }
    if (Buffer.byteLength(text ? body : JSON.stringify(body) ?? "") > maxBytes) throw tooBig();
    return body;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await limited(reader.read());
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        throw tooBig();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error?.message === tooBig().message) throw error;
    reader.cancel().catch(() => {});
    if (isTimeout(error) || signal.aborted || error?.message === timedOut().message) throw timedOut();
    throw new Error(`${what} could not be read: ${errorText(error)}`);
  }
  if (text) return Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw notJson();
  }
}
