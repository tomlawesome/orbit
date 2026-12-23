import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Integration tests sign in many times; the real Argon2id cost makes that slow.
// The helper lowers the cost for one test file only (#2127). Hashing is slow
// at the real policy, so allow plenty of time; nothing here measures speed.
vi.setConfig({ testTimeout: 30_000 });

const password = "correct horse battery staple";
const productionPrefix = "$argon2id$v=19$m=65536,t=3,p=1$";
const cheapPrefix = "$argon2id$v=19$m=8,t=1,p=1$";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Each test gets modules in their original state, so call order never matters.
beforeEach(() => {
  vi.resetModules();
});

async function freshPassword() {
  return import("@/lib/auth/password");
}

async function freshHelper() {
  return import("../integration/support/cheap-password-hashing");
}

function readRepoFile(relative: string): string {
  return readFileSync(join(repoRoot, relative), "utf8");
}

// A plain walk, skipping folders that hold installed or built code.
function walk(dir: string, found: string[] = []): string[] {
  const skipped = new Set(["node_modules", ".svelte-kit"]);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipped.has(entry.name) || full === join(repoRoot, "web", "build")) continue;
      walk(full, found);
    } else if (entry.isFile()) {
      found.push(full);
    }
  }
  return found;
}

describe("cheap password hashing helper", () => {
  it("changes nothing until it is called", async () => {
    await freshHelper();
    const { hashPassword } = await freshPassword();
    expect((await hashPassword(password)).startsWith(productionPrefix)).toBe(true);
  });

  it("gives a real Argon2id hash at the smallest cost once called", async () => {
    const helper = await freshHelper();
    helper.useCheapPasswordHashing();
    const { hashPassword } = await freshPassword();
    const first = await hashPassword(password);
    const second = await hashPassword(password);
    expect(first.startsWith(cheapPrefix)).toBe(true);
    expect(first).toMatch(/^\$argon2id\$v=19\$m=8,t=1,p=1\$[^$]{22}\$[^$]+$/u);
    // Random salts: the same password never hashes the same way twice.
    expect(second).not.toBe(first);
  });

  it("accepts the right password and refuses a wrong one, with no rehash", async () => {
    const helper = await freshHelper();
    helper.useCheapPasswordHashing();
    const { hashPassword, verifyPassword } = await freshPassword();
    const stored = await hashPassword(password);
    await expect(verifyPassword(stored, password)).resolves.toEqual({ verified: true, needsRehash: false });
    await expect(verifyPassword(stored, "correct horse battery stapl")).resolves.toMatchObject({ verified: false });
    await expect(verifyPassword(stored, password.toUpperCase())).resolves.toMatchObject({ verified: false });
    await expect(verifyPassword(stored, "Correct horse battery staple")).resolves.toMatchObject({
      verified: false,
    });
  });

  it("still verifies a hash made earlier at the production policy", async () => {
    const before = await freshPassword();
    const productionHash = await before.hashPassword(password);
    expect(productionHash.startsWith(productionPrefix)).toBe(true);

    vi.resetModules();
    const helper = await freshHelper();
    helper.useCheapPasswordHashing();
    const { verifyPassword } = await freshPassword();
    await expect(verifyPassword(productionHash, password)).resolves.toMatchObject({ verified: true });
    await expect(verifyPassword(productionHash, "wrong password entirely")).resolves.toMatchObject({
      verified: false,
    });
  });

  it("is not used by the tests about hashing cost", () => {
    for (const file of ["tests/integration/local-sign-in.test.ts", "src/lib/auth/password.test.ts"]) {
      expect(readRepoFile(file), file).not.toContain("cheap-password-hashing");
    }
  });

  it("is not imported by anything outside tests/", () => {
    const offenders: string[] = [];
    for (const top of ["src", join("web", "src"), "scripts"]) {
      for (const file of walk(join(repoRoot, top))) {
        let text: string;
        try {
          text = readFileSync(file, "utf8");
        } catch {
          continue;
        }
        if (text.includes("cheap-password-hashing")) offenders.push(file.slice(repoRoot.length + 1));
      }
    }
    expect(offenders).toEqual([]);
  });
});
