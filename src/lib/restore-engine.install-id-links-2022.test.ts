import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #2014 follow-up (ruling on finding A-S1, tracked on #2022): a folder whose
// file system cannot make hard links gets a refusal that names the cause. The
// id file is published by a temporary file and linkSync (ensureInstallId in
// restore-engine.ts). node:fs is passed through unchanged, except that
// linkSync throws an error carrying `linkFailure.code` when one is set.
// Written from the ruling alone, before the change.
const linkFailure = vi.hoisted(() => ({ code: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const linkSync = ((existing: string, created: string) => {
    if (linkFailure.code !== null) throw Object.assign(new Error(`${linkFailure.code}: link failed, link '${existing}' -> '${created}'`), { code: linkFailure.code });
    return actual.linkSync(existing, created);
  }) as typeof actual.linkSync;
  return { ...actual, linkSync, default: { ...actual, linkSync } };
});

const { ensureInstallId } = await import("./restore-engine");

const ID_FILE = ".orbit-install-id";
const NEW_LINE =
  "preflight/owner failed; could not make .orbit-install-id in this folder, because this folder's file system cannot make hard links, which a restore needs. The restore was not started and nothing was changed.";
// Today's line (L4 in restore-engine.owner-2014.test.ts).
const L4 = "preflight/owner failed; could not write .orbit-install-id in this folder, so the restore was not started and nothing was changed.";

let deployDir: string;
beforeEach(() => {
  deployDir = mkdtempSync(join(tmpdir(), "orbit-install-id-links-"));
  linkFailure.code = null;
});
afterEach(() => {
  linkFailure.code = null;
  rmSync(deployDir, { recursive: true, force: true });
});

function refusalOf(action: () => unknown): { code?: string; message?: string } | "no refusal" {
  try {
    action();
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  return "no refusal";
}

// #1990 (D/A-S1-r1): only the codes that say the file system cannot do it get the file-system line, with the code added in
// brackets (its place in the line is not fixed: the line without " (CODE)" is today's line). EPERM can also be a folder's own
// settings or a security rule, so it is said as what was seen, not as a fact about the disk.
const EPERM_LINE =
  "preflight/owner failed; could not make .orbit-install-id in this folder: the system refused to make a hard link here (EPERM), which a restore needs. A disk that cannot make hard links answers this way, and so can a folder's own settings or a security rule. The restore was not started and nothing was changed.";

describe("#2014 / #2022 the id file on a file system that cannot make hard links", () => {
  for (const code of ["ENOTSUP", "EOPNOTSUPP", "ENOSYS"]) {
    it(`a link failure with ${code} refuses with install-id-unwritable and the file-system line with (${code}) added, leaving nothing behind`, () => {
      linkFailure.code = code;
      const refusal = refusalOf(() => ensureInstallId(deployDir));
      expect(refusal).toMatchObject({ code: "install-id-unwritable" });
      const message = (refusal as { message: string }).message;
      expect(message).toContain(` (${code})`);
      expect(message.replace(` (${code})`, "")).toBe(NEW_LINE);
      expect(message).not.toContain("openssl");
      expect(message).not.toContain("by hand");
      expect(existsSync(join(deployDir, ID_FILE))).toBe(false);
      expect(readdirSync(deployDir).filter((name) => name.startsWith(`${ID_FILE}.`))).toEqual([]);
      expect(readdirSync(deployDir)).toEqual([]);
    });
  }

  it("a link failure with EPERM says what was seen, not that the disk cannot make hard links, and leaves nothing behind", () => {
    linkFailure.code = "EPERM";
    const refusal = refusalOf(() => ensureInstallId(deployDir));
    expect(refusal).toMatchObject({ code: "install-id-unwritable", message: EPERM_LINE });
    const message = (refusal as { message: string }).message;
    expect(message).not.toContain("file system cannot make hard links");
    expect(message).not.toContain("because this folder's");
    expect(existsSync(join(deployDir, ID_FILE))).toBe(false);
    expect(readdirSync(deployDir)).toEqual([]);
  });

  it("a link failure with EACCES keeps today's line, which does not mention hard links, and leaves nothing behind", () => {
    linkFailure.code = "EACCES";
    const refusal = refusalOf(() => ensureInstallId(deployDir));
    expect(refusal).toMatchObject({ code: "install-id-unwritable", message: L4 });
    expect((refusal as { message: string }).message).not.toContain("hard links");
    expect(readdirSync(deployDir)).toEqual([]);
  });
});
