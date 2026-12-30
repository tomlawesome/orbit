/**
 * The fields of a JSON body, for the routes that answer a bad one with their
 * own checks. No body, one that is not JSON or breaks off, one over the size
 * limit that declared no length, and JSON that is no object all count as no
 * fields, so they get the answer a missing field gets.
 */
export async function readLenientJson(request: Pick<Request, "json">): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}
