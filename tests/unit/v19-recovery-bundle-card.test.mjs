import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * #968 and #1508: the administrator guide keeps the full text about the
 * recovery bundle, under the heading the screen links to. The row itself, its
 * words, its link and hiding it are administration-problems-2131.test.mjs.
 */

const ADMIN_GUIDE = readFileSync(new URL("../../docs/administrator-operations.md", import.meta.url), "utf8");

const flat = (/** @type {string} */ text) => text.replace(/\s+/g, " ");

describe("the guide section the recovery-bundle row links to (#1508)", () => {
  it("links the anchor the guide's own heading makes", () => {
    const heading = /^## (Exporting a recovery bundle)$/mu.exec(ADMIN_GUIDE);
    expect(heading).not.toBeNull();
    expect(/** @type {RegExpExecArray} */ (heading)[1].toLowerCase().replace(/\s+/g, "-")).toBe("exporting-a-recovery-bundle");
  });
});

describe("the administrator guide keeps the full text (#968 case 5, and the guide halves of its cases 3 and 4)", () => {
  it("explains what makes a bundle stale after a rotation", () => {
    expect(flat(ADMIN_GUIDE)).toContain("a bundle wrapped under the previous key can no longer recover the current one");
  });

  it("explains the two-part custody", () => {
    const phrase =
      "the bundle file on storage separate from this instance, and its passphrase in a password manager or on paper — never both together";
    const guideCustody = flat(
      ADMIN_GUIDE.slice(ADMIN_GUIDE.indexOf("## Exporting a recovery bundle"), ADMIN_GUIDE.indexOf("## Restoring the document key-encryption key")),
    );
    expect(guideCustody).toContain(phrase);
  });

  it("adds a guide section the installer's completion instruction can actually point at", () => {
    expect(ADMIN_GUIDE).toContain("## Exporting a recovery bundle");
    expect(ADMIN_GUIDE).toContain("bash scripts/backup.sh");
    expect(ADMIN_GUIDE).toContain("bash scripts/export-recovery-bundle.sh");
  });
});
