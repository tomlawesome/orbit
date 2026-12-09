import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

import { AppError } from "../../lib/errors";
import { LocalDocumentStorage, openDocumentStorage } from "./storage";

const temporaryRoots: string[] = [];

async function createStorage(): Promise<{ root: string; storage: LocalDocumentStorage }> {
  const root = await mkdtemp(join(tmpdir(), "orbit-document-storage-"));
  temporaryRoots.push(root);
  return {
    root,
    storage: new LocalDocumentStorage(join(root, "objects-root"), join(root, "quarantine")),
  };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("local document storage", () => {
  it("validates and reads quarantine content through one open handle", async () => {
    const storage = new LocalDocumentStorage("unused-objects-root", "unused-quarantine-root");
    const bytes = Buffer.from("quarantine content");
    const handle = {
      stat: vi.fn().mockResolvedValue({ isFile: () => true, size: bytes.length }),
      readFile: vi.fn().mockResolvedValue(bytes),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as FileHandle;
    const openMock = vi.mocked(open).mockResolvedValueOnce(handle);

    await expect(storage.readQuarantine("quarantine-path", 1_024)).resolves.toEqual(bytes);

    expect(openMock).toHaveBeenCalledWith("quarantine-path", "r");
    expect(handle.stat).toHaveBeenCalledTimes(1);
    expect(handle.readFile).toHaveBeenCalledTimes(1);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  describe("readQuarantineHead (#1920)", () => {
    it("returns the first headBytes of a larger file, and the file's size", async () => {
      const { root, storage } = await createStorage();
      const file = join(root, "big.bin");
      const bytes = randomBytes(5_000);
      await writeFile(file, bytes);

      const result = await storage.readQuarantineHead(file, 10_000, 1_024);

      expect(result.sizeBytes).toBe(5_000);
      expect(result.head.length).toBe(1_024);
      expect(result.head.equals(bytes.subarray(0, 1_024))).toBe(true);
    });

    it("returns the whole file when it is smaller than headBytes", async () => {
      const { root, storage } = await createStorage();
      const file = join(root, "small.bin");
      const bytes = randomBytes(300);
      await writeFile(file, bytes);

      const result = await storage.readQuarantineHead(file, 10_000, 1_024);

      expect(result.sizeBytes).toBe(300);
      expect(result.head.equals(bytes)).toBe(true);
    });

    it("refuses an empty file, a file over maximumBytes and a directory as invalid quarantine, as readQuarantine does", async () => {
      const { root, storage } = await createStorage();
      const empty = join(root, "empty.bin");
      const large = join(root, "large.bin");
      await writeFile(empty, Buffer.alloc(0));
      await writeFile(large, randomBytes(2_000));

      for (const path of [empty, large, root]) {
        await expect(storage.readQuarantineHead(path, 1_000, 100)).rejects.toMatchObject({ code: "document_quarantine_invalid", status: 422 });
        await expect(storage.readQuarantineHead(path, 1_000, 100)).rejects.toBeInstanceOf(AppError);
      }
    });
  });

  it("validates and reads ciphertext through one open handle", async () => {
    const storage = new LocalDocumentStorage("objects-root", "unused-quarantine-root");
    const key = "a".repeat(64);
    const bytes = Buffer.from("ciphertext content");
    const handle = {
      stat: vi.fn().mockResolvedValue({ isFile: () => true, size: bytes.length }),
      readFile: vi.fn().mockResolvedValue(bytes),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as FileHandle;
    const openMock = vi.mocked(open).mockResolvedValueOnce(handle);

    await expect(storage.readCiphertext(key, 1_024)).resolves.toEqual(bytes);

    expect(openMock).toHaveBeenCalledWith(join("objects-root", "objects", "aa", "aa", `${key}.bin`), "r");
    expect(handle.stat).toHaveBeenCalledTimes(1);
    expect(handle.readFile).toHaveBeenCalledTimes(1);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it("streams an upload to private quarantine and verifies its declared size", async () => {
    const { storage } = await createStorage();
    const bytes = Buffer.from("%PDF-1.7\nprivate policy");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 8));
        controller.enqueue(bytes.subarray(8));
        controller.close();
      },
    });

    const received = await storage.receive(body, randomUUID(), 1_024, bytes.length);
    expect(received.sizeBytes).toBe(bytes.length);
    expect(received.leadingBytes).toEqual(bytes);
    expect(await readFile(received.quarantinePath)).toEqual(bytes);
    if (process.platform !== "win32") {
      expect((await stat(received.quarantinePath)).mode & 0o777).toBe(0o600);
    }
  });

  // #1605 SEC-D2/1 (revised, note 63063): the web server shim's minimum body rate destroys a
  // stalled upload's socket, so the body stream errors. That path must clean up.
  it("#1605: an upload whose body stream errors mid-way (socket destroyed) rejects, removes the partial quarantine file and closes the handle", async () => {
    const { root, storage } = await createStorage();
    const documentId = randomUUID();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const real = await actual.open(...(args as Parameters<typeof actual.open>));
      closeSpy = vi.spyOn(real, "close");
      return real;
    });
    let sentFirst = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sentFirst) {
          sentFirst = true;
          controller.enqueue(Buffer.from("%PDF-1.7\n"));
          return undefined;
        }
        controller.error(new Error("socket destroyed"));
        return undefined;
      },
    }, { highWaterMark: 0 });

    await expect(storage.receive(body, documentId, 1_024)).rejects.toThrow();
    expect(await readdir(join(root, "quarantine"))).toEqual([]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  // #1605 SEC-D2/1 (revised): storage keeps no idle timer; the socket layer owns stalls
  // (scripts/web-server.mjs MinRate). A silent sender is not ended by storage itself.
  it("#1605: storage has no idle timer of its own: a sender silent for a day is still pending, not ended with document_upload_timeout", async () => {
    const { storage } = await createStorage();
    let askedForMore!: () => void;
    const stalled = new Promise<void>((resolve) => { askedForMore = resolve; });
    let sentFirst = false;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller; },
      pull(controller) {
        if (!sentFirst) {
          sentFirst = true;
          controller.enqueue(Buffer.from("%PDF-1.7\n"));
          return undefined;
        }
        askedForMore();
        return new Promise<void>(() => undefined); // the sender went quiet
      },
    }, { highWaterMark: 0 });
    vi.useFakeTimers();
    let outcome: "pending" | "rejected" | "resolved" = "pending";
    let failure: unknown;
    let received!: Promise<void>;
    try {
      received = storage.receive(body, randomUUID(), 1_024).then(() => { outcome = "resolved"; }, (error: unknown) => { outcome = "rejected"; failure = error; });
      await stalled;
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    } finally {
      vi.useRealTimers();
    }
    // Real time lets any timer-driven cleanup (file removal, handle close) finish before the verdict.
    // eslint-disable-next-line no-restricted-syntax -- quiet window on real file I/O after the fake clock ends: no event says timer-driven cleanup is done (#2039 escape)
    await new Promise((resolve) => setTimeout(resolve, 500));
    const seen = outcome;
    const seenFailure = failure;
    // What the socket layer does: the body errors. Storage then cleans up.
    streamController.error(new Error("socket destroyed"));
    await received;
    expect(seenFailure).toBeUndefined();
    expect(seen).toBe("pending");
  }, 20_000);

  it("removes partial quarantine content when the size limit is exceeded", async () => {
    const { root, storage } = await createStorage();
    const documentId = randomUUID();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(17));
        controller.close();
      },
    });

    await expect(storage.receive(body, documentId, 16)).rejects.toMatchObject({ code: "document_too_large" });
    const entries = await readdir(join(root, "quarantine"));
    expect(entries.filter((entry) => entry.startsWith(`${documentId}.`))).toHaveLength(0);
  });

  // #1316: the quarantine is a small tmpfs. When it fills, the raw ENOSPC used
  // to reach the caller as a bare Error (an unexplained 500). It must surface
  // as an AppError telling the user the upload space is busy and to retry.
  it.each(["opening the quarantine file", "writing a chunk to it"])(
    "turns a full quarantine (ENOSPC while %s) into a try-again-shortly AppError, not a raw error",
    async (stage) => {
      const { root, storage } = await createStorage();
      const documentId = randomUUID();
      const full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      if (stage === "opening the quarantine file") {
        vi.mocked(open).mockRejectedValueOnce(full);
      } else {
        const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        vi.mocked(open).mockImplementationOnce(async (...args) => {
          const real = await actual.open(...(args as Parameters<typeof actual.open>));
          vi.spyOn(real, "write").mockRejectedValueOnce(full);
          return real;
        });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(8));
          controller.close();
        },
      });

      const failure = await storage.receive(body, documentId, 1_024).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(AppError);
      expect((failure as AppError).message).toMatch(/busy/i);
      expect((failure as AppError).message).toMatch(/try again/i);
      expect((failure as AppError).code).not.toBe("ENOSPC");
      const entries = await readdir(join(root, "quarantine")).catch(() => [] as string[]);
      expect(entries.filter((entry) => entry.startsWith(`${documentId}.`))).toHaveLength(0);
    },
  );

  it("writes opaque ciphertext atomically and rejects invalid storage keys", async () => {
    const { storage } = await createStorage();
    const key = storage.createStorageKey();
    const ciphertext = Buffer.from("ciphertext only");

    await storage.writeCiphertext(key, ciphertext);
    expect(await storage.readCiphertext(key, 1_024)).toEqual(ciphertext);
    expect(await storage.ciphertextExists(key)).toBe(true);
    expect((await storage.listCiphertextObjects()).map((entry) => entry.storageKey)).toEqual([key]);
    await expect(storage.writeCiphertext("../escape", ciphertext)).rejects.toThrow("Invalid document storage key");
    await storage.deleteCiphertext(key);
    expect(await storage.ciphertextExists(key)).toBe(false);
    await storage.deleteCiphertext(key);
    await expect(storage.readCiphertext(key, 1_024)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps staging ciphertext in a separate opaque namespace", async () => {
    const { root, storage } = await createStorage();
    const key = storage.createStorageKey();
    const ciphertext = Buffer.from("authenticated staging ciphertext");

    await storage.writeStagingCiphertext(key, ciphertext);
    expect(await readFile(join(root, "objects-root", "staging", `${key}.bin`))).toEqual(ciphertext);
    expect(await storage.stagingExists(key)).toBe(true);
    expect(await storage.listCiphertextObjects()).toHaveLength(0);
    expect((await storage.listStagingObjects()).map((entry) => entry.storageKey)).toEqual([key]);
    await storage.deleteStagingCiphertext(key);
    expect(await storage.stagingExists(key)).toBe(false);
  });
});

// #1316 (PR1-10): a kill between a temporary write and its rename leaves a
// `*.tmp` file that nothing else ever names. The sweep removes the stale ones
// and must leave real content and in-flight (fresh) writes alone.
describe("sweeping abandoned temporary files (#1316 PR1-10)", () => {
  const HOUR_MS = 3_600_000;

  async function plant(path: string, ageMs: number): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "unfinished write");
    // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
    const when = new Date(Date.now() - ageMs);
    await utimes(path, when, when);
  }

  async function exists(path: string): Promise<boolean> {
    return stat(path).then(
      () => true,
      () => false,
    );
  }

  async function seed() {
    const { root, storage } = await createStorage();
    await storage.initialize();
    const objectKey = storage.createStorageKey();
    const stagingKey = storage.createStorageKey();
    await storage.writeCiphertext(objectKey, Buffer.from("real object"));
    await storage.writeStagingCiphertext(stagingKey, Buffer.from("real staging"));
    const documentId = randomUUID();
    // A recovery file as `unsealToQuarantine` names it (#1571).
    const recoveryPath = join(root, "quarantine", `${documentId}.${randomBytes(16).toString("hex")}.recovery`);
    await writeFile(recoveryPath, "real recovery", { mode: 0o600 });
    const objectDir = join(root, "objects-root", "objects", objectKey.slice(0, 2), objectKey.slice(2, 4));
    const stagingDir = join(root, "objects-root", "staging");
    const quarantineDir = join(root, "quarantine");
    return { root, storage, objectKey, stagingKey, documentId, recoveryPath, objectDir, stagingDir, quarantineDir };
  }

  it("removes tmp files older than the boundary from objects, staging and quarantine, keeping real content", async () => {
    const s = await seed();
    const staleObject = join(s.objectDir, `${s.objectKey}.bin.0123456789abcdef.tmp`);
    const staleStaging = join(s.stagingDir, `${s.stagingKey}.bin.0123456789abcdef.tmp`);
    const staleRecovery = join(
      s.quarantineDir,
      `${s.documentId}.0123456789abcdef0123456789abcdef.recovery.0123456789abcdef.tmp`,
    );
    for (const path of [staleObject, staleStaging, staleRecovery]) await plant(path, 2 * HOUR_MS);
    const realUpload = join(s.quarantineDir, `${randomUUID()}.0123456789abcdef0123456789abcdef.upload`);
    await plant(realUpload, 2 * HOUR_MS);

    await s.storage.sweepTemporaryFiles(HOUR_MS);

    expect(await exists(staleObject)).toBe(false);
    expect(await exists(staleStaging)).toBe(false);
    expect(await exists(staleRecovery)).toBe(false);
    // Real content is never touched, however old.
    expect(await s.storage.readCiphertext(s.objectKey, 1_024)).toEqual(Buffer.from("real object"));
    expect(await readFile(join(s.stagingDir, `${s.stagingKey}.bin`))).toEqual(Buffer.from("real staging"));
    expect(await exists(s.recoveryPath)).toBe(true);
    expect(await exists(realUpload)).toBe(true);
  });

  it("keeps a tmp file newer than the boundary, because its write may still be in flight", async () => {
    const s = await seed();
    const freshObject = join(s.objectDir, `${s.objectKey}.bin.fedcba9876543210.tmp`);
    const freshStaging = join(s.stagingDir, `${s.stagingKey}.bin.fedcba9876543210.tmp`);
    const freshRecovery = join(
      s.quarantineDir,
      `${s.documentId}.0123456789abcdef0123456789abcdef.recovery.fedcba9876543210.tmp`,
    );
    const staleObject = join(s.objectDir, `${s.objectKey}.bin.0123456789abcdef.tmp`);
    for (const path of [freshObject, freshStaging, freshRecovery]) await plant(path, 60_000);
    await plant(staleObject, 2 * HOUR_MS);

    await s.storage.sweepTemporaryFiles(HOUR_MS);

    expect(await exists(freshObject)).toBe(true);
    expect(await exists(freshStaging)).toBe(true);
    expect(await exists(freshRecovery)).toBe(true);
    expect(await exists(staleObject)).toBe(false);
  });
});

describe("openDocumentStorage (engine-27)", () => {
  it("roots the store and its quarantine where the configuration says", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbit-open-storage-"));
    temporaryRoots.push(root);
    const storage = openDocumentStorage({ storageRoot: join(root, "store"), quarantineRoot: join(root, "quarantine") });
    expect(storage).toBeInstanceOf(LocalDocumentStorage);
    await storage.initialize();
    expect((await readdir(root)).sort()).toEqual(["quarantine", "store"]);
    // previews/ holds the kept page previews since #1433 (D14).
    expect((await readdir(join(root, "store"))).sort()).toEqual(["objects", "previews", "staging"]);
  });
});
