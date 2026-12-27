import { AppError } from "@/lib/app-error";

/** The name an upload's file goes by. It travels as a header because the body is the raw file. */
export function documentFilename(headers: Headers): string {
  const encoded = headers.get("x-orbit-filename");
  if (!encoded) throw new AppError("document_filename_required", "The document filename is required", 422);
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new AppError("document_filename_invalid", "The document filename is invalid", 422);
  }
}

/** The size the sender says the file has, in the header its route reads; undefined when it says none. */
export function declaredBytes(headers: Headers, name: "content-length" | "x-orbit-declared-bytes"): number | undefined {
  const declared = headers.get(name);
  if (!declared) return undefined;
  const bytes = Number(declared);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new AppError("document_size_invalid", "The document size is invalid", 422);
  return bytes;
}
