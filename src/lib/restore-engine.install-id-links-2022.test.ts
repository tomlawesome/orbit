import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  "preflight/owner failed; could not make .orbit-install-id in this folder, because this folder's file system cannot make hard links. The restore was not started and nothing was changed. To get the restore through, make the file by hand: run openssl rand -hex 16 > .orbit-install-id in this folder, then run the restore again. See \"Restore\" in docs/upgrades-and-backups.md.";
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

describe("#2014 / #2022 the id file on a file system that cannot make hard links", () => {
  for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]) {
    it(`a link failure with ${code} refuses with install-id-unwritable and the hard-links line, leaving nothing behind`, () => {
      linkFailure.code = code;
      const refusal = refusalOf(() => ensureInstallId(deployDir));
      expect(refusal).toMatchObject({ code: "install-id-unwritable", message: NEW_LINE });
      expect(existsSync(join(deployDir, ID_FILE))).toBe(false);
      expect(readdirSync(deployDir).filter((name) => name.startsWith(`${ID_FILE}.`))).toEqual([]);
      expect(readdirSync(deployDir)).toEqual([]);
    });
  }

  it("a link failure with EACCES keeps today's line, which does not mention hard links, and leaves nothing behind", () => {
    linkFailure.code = "EACCES";
    const refusal = refusalOf(() => ensureInstallId(deployDir));
    expect(refusal).toMatchObject({ code: "install-id-unwritable", message: L4 });
    expect((refusal as { message: string }).message).not.toContain("hard links");
    expect(readdirSync(deployDir)).toEqual([]);
  });

  it("an id file made by hand (32 lowercase hex characters and a newline) is this install's id: returned, not replaced", () => {
    const byHand = "0123456789abcdef0123456789abcdef\n";
    writeFileSync(join(deployDir, ID_FILE), byHand);
    linkFailure.code = "EPERM";
    expect(ensureInstallId(deployDir)).toBe("0123456789abcdef0123456789abcdef");
    expect(readFileSync(join(deployDir, ID_FILE), "utf8")).toBe(byHand);
    expect(readdirSync(deployDir)).toEqual([ID_FILE]);
  });
});
