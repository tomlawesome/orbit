// #2007 (note 74855, test 6): the engine's commit moves the rollback copy to
// orbit-install-backups/<stamp>/files with one rename. When that rename throws
// EXDEV (the destination is on another filesystem or mount, one that appeared
// after install.sh's check), the commit removes its `committed` marker, the
// files are rolled back, and the refusal says why. Written from the note alone,
// before the change. Failing now: the refusal carries no cause.
//
// The rename is made to throw by wrapping node:fs's renameSync, for the one
// call whose destination is the kept path; every other rename is the real one.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const exdev = vi.hoisted(() => ({ destinationEnding: null as string | null, code: "EXDEV" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
      if (exdev.destinationEnding !== null && String(to).endsWith(exdev.destinationEnding)) {
        throw Object.assign(new Error(`${exdev.code}: rename failed, rename '${String(from)}' -> '${String(to)}'`), { code: exdev.code, syscall: "rename" });
      }
      return actual.renameSync(from, to);
    },
  };
});

import { InstallTransaction, InstallTransactionRefusal, STAGING_DIRECTORY_PREFIX, type ManagedPath } from "./install-transaction";

const envManaged: ManagedPath = { path: ".env-orbit", type: "file" };
const secretsManaged: ManagedPath = { path: ".orbit-secrets", type: "directory" };

const stamp = "20260101T000000Z";
const keepAt = `orbit-install-backups/${stamp}/files`;
const previousEnv = "APP_URL=https://old.example.invalid\n";
const previousSecret = "previous-secret-bytes\n";

let targetDir: string;

beforeEach(() => {
  targetDir = mkdtempSync(join(tmpdir(), "orbit-install-tx-exdev-"));
  exdev.destinationEnding = null;
  exdev.code = "EXDEV";
});

afterEach(() => {
  exdev.destinationEnding = null;
  rmSync(targetDir, { recursive: true, force: true });
});

describe("commit({ keepOriginalsAt }) when the move to the kept destination crosses filesystems (#2007)", () => {
  function updatedFolder() {
    writeFileSync(join(targetDir, ".env-orbit"), previousEnv, { mode: 0o600 });
    mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
    writeFileSync(join(targetDir, ".orbit-secrets", "document-kek"), previousSecret, { mode: 0o600 });
    mkdirSync(join(targetDir, "orbit-install-backups", stamp), { recursive: true, mode: 0o700 });
    const tx = InstallTransaction.begin(targetDir, [envManaged, secretsManaged, { path: "docker-compose.yml", type: "file" }]);
    writeFileSync(join(targetDir, ".orbit-secrets", "document-kek"), "new-secret-bytes\n", { mode: 0o600 });
    tx.writeStagedFile(".env-orbit", "APP_URL=https://new.example.invalid\n", 0o600);
    tx.commitMove(".env-orbit", "file");
    tx.writeStagedFile("docker-compose.yml", "services: {}\n", 0o644);
    tx.commitMove("docker-compose.yml", "file");
    return tx;
  }

  it("removes the committed marker, rolls the files back, and says it is a different disk or mount", () => {
    const tx = updatedFolder();
    exdev.destinationEnding = keepAt;
    let refusal: unknown;
    try {
      tx.commit({ keepOriginalsAt: keepAt });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(InstallTransactionRefusal);
    expect((refusal as InstallTransactionRefusal).message).toBe(
      `The previous files could not be kept at ${keepAt} because it is on a different disk or mount from the folder; nothing was changed.`,
    );
    expect(tx.isCommitted()).toBe(false);
    expect(existsSync(join(tx.stagingDir, "committed"))).toBe(false);
    tx.dispose();
    // Rolled back: the previous files are in place, the new compose file is gone, nothing was kept, no staging is left.
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(previousEnv);
    expect(readFileSync(join(targetDir, ".orbit-secrets", "document-kek"), "utf8")).toBe(previousSecret);
    expect(existsSync(join(targetDir, "docker-compose.yml"))).toBe(false);
    expect(existsSync(join(targetDir, keepAt))).toBe(false);
    expect(readdirSync(targetDir).filter((name) => name.startsWith(STAGING_DIRECTORY_PREFIX))).toEqual([]);
  });

  it("a failure that is not EXDEV keeps the old wording (no claim about disks or mounts)", () => {
    const tx = updatedFolder();
    // The destination is absent, so the rename itself is reached and throws EACCES.
    exdev.code = "EACCES";
    exdev.destinationEnding = keepAt;
    let refusal: unknown;
    try {
      tx.commit({ keepOriginalsAt: keepAt });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(InstallTransactionRefusal);
    expect((refusal as InstallTransactionRefusal).message).toBe(`The previous files could not be kept at ${keepAt}; nothing was changed.`);
    expect((refusal as InstallTransactionRefusal).message).not.toMatch(/different disk or mount/u);
    expect(tx.isCommitted()).toBe(false);
    tx.dispose();
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(previousEnv);
  });
});
