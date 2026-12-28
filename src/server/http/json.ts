const encoder = new TextEncoder();

/**
 * A JSON answer, as SvelteKit's `json()` made it: `Response.json` sends no
 * content-length, and answers must not change by moving (#1326).
 */
export function json(data: unknown, init?: ResponseInit): Response {
  const body = JSON.stringify(data);
  const headers = new Headers(init?.headers);
  if (!headers.has("content-length")) headers.set("content-length", String(encoder.encode(body).byteLength));
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(body, { ...init, headers });
}
