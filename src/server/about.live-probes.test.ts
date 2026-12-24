import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The About page's first card as the running server builds it (#1256): with no
 * probes handed in, each service is asked through its own module, and a
 * service whose configuration says it is switched off is shown as "off". The
 * sibling about.test.ts stands its own probes in; these tests hold the live
 * set to the same rules. Without them, nothing in the fast chunks reached the
 * live set on purpose: it ran only when a page test happened to boot the
 * server's start-up hook before its process ended.
 */

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  getDocumentConfig: vi.fn(),
  selectedExtractionModel: vi.fn(),
  readExtractionModelVersion: vi.fn(),
  readClamAvVersion: vi.fn(),
  readTikaVersion: vi.fn(),
}));

vi.mock("@/db", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("@/server/documents/config", async (original) => ({ ...(await original<object>()), getDocumentConfig: mocks.getDocumentConfig }));
vi.mock("@/server/documents/model-extraction", async (original) => ({
  ...(await original<object>()),
  selectedExtractionModel: mocks.selectedExtractionModel,
  readExtractionModelVersion: mocks.readExtractionModelVersion,
}));
vi.mock("@/server/documents/scanner", async (original) => ({ ...(await original<object>()), readClamAvVersion: mocks.readClamAvVersion }));
vi.mock("@/server/documents/tika", async (original) => ({ ...(await original<object>()), readTikaVersion: mocks.readTikaVersion }));

const CONFIG = {
  scanMode: "enforce",
  tika: { url: "http://tika.example.test:9998", timeoutMs: 30_000 },
  clamAv: { host: "clamav.example.test", port: 3310, timeoutMs: 30_000 },
};

/** The live probes keep their saved answers for the life of the module, so every test starts a fresh one. */
async function aboutFacts() {
  vi.resetModules();
  const about = await import("@/server/about");
  return about.getAboutFacts(undefined, {});
}
const row = (facts: Awaited<ReturnType<typeof aboutFacts>>, id: string) => facts.sidecars.find((one) => one.id === id);

/* The first import compiles everything About reaches, which takes seconds on a
   busy machine; it is done here, with its own limit, so no test's own limit
   has to cover it. */
beforeAll(async () => {
  await import("@/server/about");
}, 30_000);

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.execute.mockResolvedValue([{ version: "PostgreSQL 18.0 on x86_64-pc-linux-musl, compiled by gcc, 64-bit" }]);
  mocks.getDocumentConfig.mockReturnValue(CONFIG);
  mocks.selectedExtractionModel.mockReturnValue("qwen3:8b");
  mocks.readExtractionModelVersion.mockResolvedValue("0.35.1");
  mocks.readClamAvVersion.mockResolvedValue("ClamAV 1.5.4/27800/Mon Oct  6 09:12:00 2026");
  mocks.readTikaVersion.mockResolvedValue("Apache Tika 4.1.0");
});

describe("the live probes behind the About card", () => {
  it("reads each running service's own version through its own module", async () => {
    const facts = await aboutFacts();

    expect(row(facts, "postgres")).toEqual({ id: "postgres", state: "running", version: "18.0" });
    expect(row(facts, "tika")).toEqual({ id: "tika", state: "running", version: "4.1.0" });
    expect(row(facts, "clamav")).toEqual({ id: "clamav", state: "running", version: "1.5.4" });
    expect(row(facts, "ollama")).toEqual({ id: "ollama", state: "running", version: "0.35.1" });
  });

  it("asks the virus scanner for its version for two seconds at most, however long its scans may take", async () => {
    await aboutFacts();

    expect(mocks.readClamAvVersion).toHaveBeenCalledWith({ host: "clamav.example.test", port: 3310, timeoutMs: 2_000 });
  });

  it("keeps a scanner's own shorter limit", async () => {
    mocks.getDocumentConfig.mockReturnValue({ ...CONFIG, clamAv: { ...CONFIG.clamAv, timeoutMs: 500 } });

    await aboutFacts();

    expect(mocks.readClamAvVersion).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 500 }));
  });

  it("shows a service its configuration switches off as off, and never asks it", async () => {
    mocks.getDocumentConfig.mockReturnValue({ ...CONFIG, scanMode: "disabled", tika: { ...CONFIG.tika, url: undefined } });
    mocks.selectedExtractionModel.mockReturnValue(undefined);

    const facts = await aboutFacts();

    expect(row(facts, "tika")).toEqual({ id: "tika", state: "off", version: null });
    expect(row(facts, "clamav")).toEqual({ id: "clamav", state: "off", version: null });
    expect(row(facts, "ollama")).toEqual({ id: "ollama", state: "off", version: null });
    expect(row(facts, "postgres")?.state).toBe("running");
    expect(mocks.readTikaVersion).not.toHaveBeenCalled();
    expect(mocks.readClamAvVersion).not.toHaveBeenCalled();
    expect(mocks.readExtractionModelVersion).not.toHaveBeenCalled();
  });

  it("with the document settings unreadable the scanner is not known rather than a failure of the page", async () => {
    mocks.getDocumentConfig.mockImplementation(() => {
      throw new Error("invalid document settings");
    });

    const facts = await aboutFacts();

    expect(row(facts, "clamav")).toEqual({ id: "clamav", state: "running", version: null });
    expect(row(facts, "tika")).toEqual({ id: "tika", state: "off", version: null });
    expect(mocks.readClamAvVersion).not.toHaveBeenCalled();
    expect(row(facts, "postgres")?.version).toBe("18.0");
  });

  it("an unreadable database answer is not known, and carries no error text", async () => {
    mocks.execute.mockResolvedValue([{ version: 18 }]);

    const facts = await aboutFacts();

    expect(row(facts, "postgres")).toEqual({ id: "postgres", state: "running", version: null });
    expect(JSON.stringify(facts)).not.toMatch(/example\.test/);
  });

  it("a database that cannot be asked is not known, and the other services still answer", async () => {
    mocks.execute.mockRejectedValue(new Error("connection refused at db.example.test:5432"));

    const facts = await aboutFacts();

    expect(row(facts, "postgres")).toEqual({ id: "postgres", state: "running", version: null });
    expect(row(facts, "tika")?.version).toBe("4.1.0");
    expect(JSON.stringify(facts)).not.toMatch(/refused|db\.example\.test/);
  });
});
