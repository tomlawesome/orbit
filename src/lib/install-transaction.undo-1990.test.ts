// #1990 L9 (engine): the engine's own undo never leaves a saved copy that is signed and not whole. Written from the
// specification alone, before the change; red until it is built.
//
// Repair restores from a staging folder whose copy carries the sign rollback/original.whole, and reads a path missing
// from that copy as "made by the interrupted run". So, wherever the undo or the clean-up is killed: signed means every
// saved path is there. node:fs is wrapped so that a run can be "killed" after any one of its writes: from then on every
// write throws, as a dead process writes nothing, and the folder stays as it was at that moment. A recursive removal
// is walked entry by entry, so it can be cut short too. Checks read the folder, not the calls; the one exception is the
// flush of rollback/ before a saved file is moved, which nothing on disk shows short of a power cut.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({
  armed: false,
  dead: false,
  /** No byte can be written: a copy leaves half a file and throws ENOSPC. */
  full: false,
  refuse: null as null | ((op: string, path: string, to: string) => boolean),
  after: null as null | ((op: string, path: string, to: string) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fail = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code });
  function step<T>(op: string, path: string, to: string, act: () => T): T {
    if (!disk.armed) return act();
    if (disk.dead) throw fail("KILLED", path);
    if (disk.refuse?.(op, path, to)) throw fail("EIO", path);
    const result = act();
    disk.after?.(op, path, to);
    return result;
  }
  const real = actual as unknown as Record<string, (...args: unknown[]) => unknown>;
  const onPath = (name: string) => (...args: unknown[]) => step(name, String(args[0]), "", () => real[name](...args));
  const twoPaths = (name: string) => (...args: unknown[]) => step(name, String(args[0]), String(args[1]), () => real[name](...args));
  const opened = (descriptor: unknown) => actual.readlinkSync(`/proc/self/fd/${String(descriptor)}`);
  const bytes = (name: string, target: (args: unknown[]) => string) => (...args: unknown[]) =>
    step(name, String(args[0]), target(args), () => {
      if (!disk.armed || !disk.full) return real[name](...args);
      if (name === "copyFileSync") actual.writeFileSync(target(args), "half");
      throw fail("ENOSPC", target(args));
    });
  const remove = (path: string): void => {
    if (!actual.lstatSync(path).isDirectory()) return void step("unlink", path, "", () => actual.unlinkSync(path));
    for (const name of actual.readdirSync(path).sort()) remove(`${path}/${name}`);
    step("rmdir", path, "", () => actual.rmdirSync(path));
  };
  return {
    ...actual,
    ...Object.fromEntries(["rmdirSync", "mkdirSync", "mkdtempSync", "chmodSync"].map((name) => [name, onPath(name)])),
    ...Object.fromEntries(["linkSync", "symlinkSync"].map((name) => [name, twoPaths(name)])),
    renameSync: (from: string, to: string) => step("rename", from, to, () => actual.renameSync(from, to)),
    unlinkSync: (path: string) => step("unlink", path, "", () => actual.unlinkSync(path)),
    copyFileSync: bytes("copyFileSync", (args) => String(args[1])),
    cpSync: bytes("cpSync", (args) => String(args[1])),
    writeFileSync: bytes("writeFileSync", (args) => String(args[0])),
    writeSync: bytes("writeSync", (args) => String(args[0])),
    fchmodSync: (descriptor: number, mode: number) => step("fchmod", opened(descriptor), "", () => actual.fchmodSync(descriptor, mode)),
    // Not really flushed: only the order matters here, and a sweep makes thousands.
    fsyncSync: (descriptor: number) => (disk.armed ? step("fsync", opened(descriptor), "", () => {}) : actual.fsyncSync(descriptor)),
    openSync: (path: string, flags: string | number = "r", mode?: number) => {
      const writes = typeof flags === "number" ? (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR | actual.constants.O_CREAT)) !== 0 : flags !== "r";
      return writes ? step("open", path, "", () => actual.openSync(path, flags, mode)) : actual.openSync(path, flags, mode);
    },
    rmSync: (path: string, options?: import("node:fs").RmOptions) => {
      if (!disk.armed) return actual.rmSync(path, options);
      if (disk.dead) throw fail("KILLED", path);
      if (options?.force && !actual.lstatSync(path, { throwIfNoEntry: false })) return;
      if (options?.recursive) remove(path);
      else step("unlink", path, "", () => actual.rmSync(path, options));
    },
  };
});

import { InstallTransaction, ORIGINAL_WHOLE_SIGN, STAGING_DIRECTORY_PREFIX, type ManagedPath } from "./install-transaction";

const managed: ManagedPath[] = [
  { path: "docker-compose.yml", type: "file" },
  { path: "scripts/configure.sh", type: "file" },
  { path: "update.sh", type: "file" },
  { path: ".env-orbit", type: "file" },
  { path: ".orbit-secrets", type: "directory" },
];
const MADE_BY_THE_RUN = "update.sh";
const saved = managed.map(({ path }) => path).filter((path) => path !== MADE_BY_THE_RUN);

const folders: string[] = [];
function disarm(): void {
  Object.assign(disk, { armed: false, dead: false, full: false, refuse: null, after: null });
}
afterEach(() => {
  disarm();
  while (folders.length > 0) rmSync(folders.pop()!, { recursive: true, force: true });
});

/** What is at `path`, with modes and bytes, a folder entry by entry; null when nothing is. */
function tree(path: string): string | null {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats) return null;
  const mode = (stats.mode & 0o777).toString(8);
  if (!stats.isDirectory()) return `${mode}:${readFileSync(path).toString("base64")}`;
  return JSON.stringify([mode, ...readdirSync(path).sort().map((name) => [name, tree(join(path, name))])]);
}
const treesOf = (root: string) => Object.fromEntries(saved.map((path) => [path, tree(join(root, path))]));
function* below(path: string): Generator<string> {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of readdirSync(path)) {
    yield join(path, name);
    yield* below(join(path, name));
  }
}

function folder(): string {
  const targetDir = mkdtempSync(join(tmpdir(), "orbit-install-tx-undo-"));
  folders.push(targetDir);
  mkdirSync(join(targetDir, "scripts"));
  mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://one.invalid\n", { mode: 0o600 });
  writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
  writeFileSync(join(targetDir, "scripts/configure.sh"), "#!/usr/bin/env bash\n", { mode: 0o755 });
  writeFileSync(join(targetDir, ".orbit-secrets/document-kek"), "k".repeat(64), { mode: 0o600 });
  writeFileSync(join(targetDir, ".orbit-secrets/session-secret"), "s".repeat(64), { mode: 0o600 });
  return targetDir;
}
/** A run that has changed every managed path and not committed. */
function changedRun() {
  const targetDir = folder();
  const before = treesOf(targetDir);
  const tx = InstallTransaction.begin(targetDir, managed);
  for (const { path, type } of managed) {
    if (type === "directory") writeFileSync(join(targetDir, path, "session-secret"), "n".repeat(64));
    else {
      tx.writeStagedFile(path, `new ${path}\n`, 0o640);
      tx.commitMove(path, "file");
    }
  }
  const sign = join(tx.rollbackDir, ORIGINAL_WHOLE_SIGN);
  return { targetDir, tx, before, changed: treesOf(targetDir), sign };
}
type Run = ReturnType<typeof changedRun>;

/** A signed copy with a saved path missing or not as it was. */
function lyingSign(rollbackDir: string, before: Run["before"]): string[] {
  if (!existsSync(join(rollbackDir, ORIGINAL_WHOLE_SIGN))) return [];
  return saved.filter((path) => tree(join(rollbackDir, "original", path)) !== before[path]).map((path) => `the copy is signed and ${path} is not whole in it`);
}
/** A live path that is neither the old nor the new one while nothing whole stands ready to be renamed there. */
function removedTooSoon({ targetDir, tx, before, changed, sign }: Run): string[] {
  return saved.filter((path) => {
    const live = tree(join(targetDir, path));
    if (live === before[path] || live === changed[path]) return false;
    const ready = [...below(tx.rollbackDir)].filter((entry) => !existsSync(sign) || !entry.startsWith(tx.originalDir + "/"));
    return !ready.some((entry) => tree(entry) === before[path]);
  }).map((path) => `the live ${path} is gone and its replacement is not ready`);
}

/** Runs `prepare` afresh and its `run` killed after 1, 2, 3... writes, until it ends by itself; each fault where first found. */
function killedAnywhere(prepare: () => { run: () => void; faults: () => string[]; watch?: (op: string, path: string, to: string) => void }): string[] {
  const found = new Map<string, string>();
  for (let limit = 1, killed = true; killed; limit += 1) {
    const { run, faults, watch } = prepare();
    let writes = 0;
    let last = "";
    disk.after = (op, path, to) => {
      watch?.(op, path, to);
      writes += 1;
      last = `${op} ${path.slice(tmpdir().length)}`;
      if (writes === limit) disk.dead = true;
    };
    disk.armed = true;
    try {
      run();
    } catch { /* what a killed run throws is nothing: the folder is judged */ }
    killed = disk.dead;
    disarm();
    for (const fault of faults()) if (!found.has(fault)) found.set(fault, `killed after write ${limit} (${last}): ${fault}`);
  }
  return [...found.values()];
}

describe("the undo puts files back from a copy of the saved ones (#1990 L9a)", () => {
  it("after an undo that worked, rollback/original still holds every path byte for byte, a folder too, and its sign", () => {
    const { targetDir, tx, before, sign } = changedRun();
    expect(tx.rollback()).toEqual({ ok: true, failures: [] });
    expect(treesOf(targetDir)).toEqual(before);
    expect(existsSync(join(targetDir, MADE_BY_THE_RUN))).toBe(false);
    expect(treesOf(tx.originalDir), "the saved copy").toEqual(before);
    expect(existsSync(sign), "the sign").toBe(true);
    tx.dispose();
    expect(existsSync(tx.stagingDir)).toBe(false);
  });

  it("one path cannot be put back (its parent is gone): the others are back, and the signed copy still holds every path", () => {
    const { targetDir, tx, before, sign } = changedRun();
    rmSync(join(targetDir, "scripts"), { recursive: true });
    expect(tx.rollback().failures).toEqual([{ path: "scripts/configure.sh", reason: "unsafe-parent" }]);
    expect(treesOf(targetDir)).toEqual({ ...before, "scripts/configure.sh": null });
    expect(existsSync(sign), "the sign").toBe(true);
    expect(treesOf(tx.originalDir), "the saved copy").toEqual(before);
    tx.dispose();
  });

  it("the rename onto one live path fails: reported restore-failed, the others are back, and the signed copy still holds every path", () => {
    const { targetDir, tx, before, sign } = changedRun();
    disk.refuse = (op, _path, to) => op === "rename" && to === join(targetDir, ".env-orbit");
    disk.armed = true;
    const { failures } = tx.rollback();
    disarm();
    expect(failures).toEqual([{ path: ".env-orbit", reason: "restore-failed" }]);
    expect(treesOf(targetDir)).toEqual({ ...before, ".env-orbit": expect.toSatisfy((live) => live !== before[".env-orbit"]) });
    expect(existsSync(sign), "the sign").toBe(true);
    expect(treesOf(tx.originalDir), "the saved copy").toEqual(before);
  });

  it("only the rename of the ready folder into place fails: the live folder is moved back as it was, reported restore-failed, and the signed copy is whole", () => {
    const { targetDir, tx, before, sign } = changedRun();
    const live = join(targetDir, ".orbit-secrets");
    chmodSync(live, 0o750); // so the live folder and the saved one differ in mode too
    const stood = tree(live);
    // The inode shows that the same folder came back, not a copy of it.
    const identity = () => (({ ino, uid, gid }) => ({ ino, uid, gid }))(lstatSync(live));
    const stoodAs = identity();
    let refused = 0;
    // Only what holds the saved contents is refused; moving the live folder back onto its place is let through.
    disk.refuse = (op, from, to) => {
      const ready = op === "rename" && to === live && tree(from) === before[".orbit-secrets"];
      if (ready) refused += 1;
      return ready;
    };
    disk.armed = true;
    const { failures } = tx.rollback();
    disarm();
    expect(refused).toBe(1);
    expect(failures).toEqual([{ path: ".orbit-secrets", reason: "restore-failed" }]);
    expect(treesOf(targetDir)).toEqual({ ...before, ".orbit-secrets": stood });
    expect(identity()).toEqual(stoodAs);
    expect(existsSync(sign), "the sign").toBe(true);
    expect(treesOf(tx.originalDir), "the saved copy").toEqual(before);
  });

  it("the flush of the live parent folder fails after the rename: the file is back but reported restore-failed, the others too are back, and the staging folder is kept", () => {
    const { targetDir, tx, before, sign } = changedRun();
    disk.refuse = (op, path) => op === "fsync" && path === join(targetDir, "scripts");
    disk.armed = true;
    const { failures } = tx.rollback();
    const live = treesOf(targetDir);
    const disposed = tx.dispose();
    disarm();
    expect(failures).toEqual([{ path: "scripts/configure.sh", reason: "restore-failed" }]);
    expect(live).toEqual(before);
    expect(disposed).toMatchObject({ rollbackSucceeded: false, stagingDirectoryRemoved: false, preservedStagingDirectory: tx.stagingDir });
    expect(treesOf(targetDir)).toEqual(before);
    expect(existsSync(sign), "the sign").toBe(true);
    expect(treesOf(tx.originalDir), "the saved copy").toEqual(before);
  });

  it("killed after any write of the undo or its clean-up: a signed copy is whole, and no live path went before its replacement was ready", () => {
    expect(killedAnywhere(() => {
      const made = changedRun();
      return { run: () => made.tx.dispose(), faults: () => [...lyingSign(made.tx.rollbackDir, made.before), ...removedTooSoon(made)] };
    })).toEqual([]);
  });
});

describe("the undo on a full disk (#1990 L9b)", () => {
  it("the files are put back by moving the saved ones, the sign gone and rollback/ flushed before the first move, killed after any write", () => {
    let ended: Run | undefined;
    const found = killedAnywhere(() => {
      const made = (ended = changedRun());
      const moves: string[] = [];
      let flushed = false;
      disk.full = true;
      return {
        run: () => made.tx.dispose(),
        watch: (op, path) => {
          if (op === "fsync" && path === made.tx.rollbackDir) flushed = !existsSync(made.sign);
          if (op !== "rename" || !path.startsWith(made.tx.originalDir + "/")) return;
          if (existsSync(made.sign)) moves.push(`${path.slice(made.tx.originalDir.length + 1)} left the copy while it was signed`);
          else if (!flushed) moves.push(`${path.slice(made.tx.originalDir.length + 1)} left the copy before the sign's removal was flushed`);
        },
        faults: () => [...moves, ...lyingSign(made.tx.rollbackDir, made.before), ...removedTooSoon(made)],
      };
    });
    expect(treesOf(ended!.targetDir), "the run nobody killed put every file back").toEqual(ended!.before);
    expect(existsSync(ended!.tx.stagingDir)).toBe(false);
    expect(found).toEqual([]);
  });

  it("the sign cannot be removed either: nothing is moved, every path is reported restore-failed and still stands", () => {
    const { targetDir, tx, before, changed, sign } = changedRun();
    Object.assign(disk, { armed: true, full: true, refuse: (_op: string, path: string) => path === sign });
    const { failures } = tx.rollback();
    disarm();
    expect(treesOf(tx.originalDir), "the saved copy").toEqual(before);
    expect(existsSync(sign), "the sign").toBe(true);
    expect(treesOf(targetDir), "the live files").toEqual(changed);
    expect(failures).toEqual(saved.map((path) => ({ path, reason: "restore-failed" })));
  });
});

describe("the sign goes first when the staging folder is removed (#1990 L9c)", () => {
  it("the sign cannot be removed: a staging folder left behind still holds a whole copy", () => {
    const { targetDir, tx, before, sign } = changedRun();
    Object.assign(disk, { armed: true, refuse: (_op: string, path: string) => path === sign });
    const result = tx.dispose();
    disarm();
    expect(result.stagingDirectoryRemoved).toBe(false);
    expect(treesOf(targetDir)).toEqual(before);
    expect(lyingSign(tx.rollbackDir, before)).toEqual([]);
  });

  it("a run that never began writing, killed after any write of its clean-up: a signed copy is whole", () => {
    expect(killedAnywhere(() => {
      const targetDir = folder();
      const before = treesOf(targetDir);
      const tx = InstallTransaction.begin(targetDir, managed);
      return { run: () => tx.dispose(), faults: () => lyingSign(tx.rollbackDir, before) };
    })).toEqual([]);
  });

  it("a committed run, killed after any write of its clean-up: a signed copy is whole and still marked committed", () => {
    expect(killedAnywhere(() => {
      const { tx, before, sign } = changedRun();
      tx.commit();
      const unmarked = () => (existsSync(sign) && !existsSync(join(tx.stagingDir, "committed")) ? ["the copy is signed and no longer marked committed"] : []);
      return { run: () => tx.dispose(), faults: () => [...lyingSign(tx.rollbackDir, before), ...unmarked()] };
    })).toEqual([]);
  });

  it("a start that fails once the sign is written, killed after any write: a signed copy is whole and no live file changed", () => {
    expect(killedAnywhere(() => {
      const targetDir = folder();
      const before = treesOf(targetDir);
      disk.refuse = (op, path) => op === "fsync" && path.endsWith(`/${ORIGINAL_WHOLE_SIGN}`);
      return {
        run: () => InstallTransaction.begin(targetDir, managed),
        faults: () => {
          expect(treesOf(targetDir)).toEqual(before);
          return readdirSync(targetDir).filter((name) => name.startsWith(STAGING_DIRECTORY_PREFIX)).flatMap((name) => lyingSign(join(targetDir, name, "rollback"), before));
        },
      };
    })).toEqual([]);
  });
});
