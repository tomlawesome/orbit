/**
 * The `token` of a `{ token }` body, for the routes where the token is the
 * link somebody was mailed (#1326, ADR-0035 C). A body that is not JSON, or
 * whose token is missing or not text, counts as an empty token, so it gets the
 * answer an unknown one gets and tells nobody more.
 */
export async function tokenFrom(request: Request): Promise<string> {
  const body: unknown = await request.json().catch(() => null);
  const token = body && typeof body === "object" ? (body as { token?: unknown }).token : undefined;
  return typeof token === "string" ? token : "";
}
