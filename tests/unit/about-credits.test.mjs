import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { svelteCompile } from "../support/svelte-compiled.mjs";

import { CREDITS, FONTS, SIDECARS } from "../../web/src/lib/about/credits.js";
import { creditsView, librariesOf, licencePartsOf, sidecarVersionOf, slug, spdxUrl } from "../../web/src/lib/about/group.js";

/*
 * The About page's cards 2 and 3 (#1256): four groups, each alphabetical;
 * every licence once, with how many entries use it; the libraries' A–Z
 * strip; and the hand-kept lists kept true to what Orbit actually ships.
 */

const LIBRARIES = [
  { name: "zod", version: "4.6.5", licence: "MIT", author: "Colin McDonnell", source: "https://zod.dev/" },
  { name: "@napi-rs/canvas", version: "1.0.9", licence: "MIT", author: "", source: "https://github.com/Brooooooklyn/canvas" },
  { name: "dompurify", version: "3.2.0", licence: "(MPL-2.0 OR Apache-2.0)", author: "Dr.-Ing. Mario Heiderich", source: "https://github.com/cure53/DOMPurify" },
  { name: "Buffer-shim", version: "1.0.0", licence: "", author: "", source: "https://www.npmjs.com/package/Buffer-shim" },
];

const view = (libraries = LIBRARIES) =>
  creditsView({ pictures: CREDITS, fonts: FONTS, sidecars: SIDECARS, libraries });

describe("creditsView (#1256)", () => {
  it("draws the five groups in the record's order, with their counts (System packages since #1781)", () => {
    const { groups } = view();
    expect(groups.map((group) => [group.title, group.count])).toEqual([
      ["Pictures", CREDITS.length],
      ["Fonts", FONTS.length],
      ["Libraries", LIBRARIES.filter((library) => library.kind !== "apk").length],
      ["System packages", LIBRARIES.filter((library) => library.kind === "apk").length],
      ["Sidecar images", SIDECARS.length],
    ]);
  });

  it("lists each group alphabetically by name, a scope's @ ignored and case folded", () => {
    for (const group of view().groups) {
      const names = (group.entries ?? []).map((entry) => entry.name.replace(/^@/, "").toLowerCase());
      expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en")));
    }
    expect(view().groups[2].entries?.map((entry) => entry.name)).toEqual(
      ["Buffer-shim", "dompurify", "@napi-rs/canvas", "zod"]);
  });

  it("gives every entry its own #credit- id", () => {
    const ids = view().groups.flatMap((group) => (group.entries ?? []).map((entry) => entry.id));
    expect(ids.every((id) => id.startsWith("credit-"))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("lists every licence once, alphabetically, counting each entry that uses it once", () => {
    const { licences } = view();
    const names = licences.map((licence) => licence.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), "en")));
    const users = Object.fromEntries(licences.map((licence) => [licence.key, licence.users]));
    // Two libraries and Ollama.
    expect(users.MIT).toBe(3);
    // One library, under an OR, and Tika.
    expect(users["Apache-2.0"]).toBe(2);
    expect(users["MPL-2.0"]).toBe(1);
    expect(users["OFL-1.1"]).toBe(FONTS.length);
    // The three NASA pictures (the Earth, the gold world, the gold moon) share one licence row.
    expect(users["Public domain (NASA imagery is not copyrighted)"]).toBe(3);
  });

  it("links SBOM ids to SPDX, hand-kept licences to their own text, and the fonts to the bundled OFL", () => {
    const byKey = Object.fromEntries(view().licences.map((licence) => [licence.key, licence]));
    expect(byKey["MPL-2.0"].href).toBe("https://spdx.org/licenses/MPL-2.0.html");
    expect(byKey["OFL-1.1"].href).toBe("/licenses/fonts.txt");
    expect(byKey.PostgreSQL.href).toBe("https://www.postgresql.org/about/licence/");
    expect(byKey["MPL-2.0"].id).toBe("licence-mpl-2-0");
  });

  it("links each licence an entry names to that licence's row in card 3", () => {
    const { groups, licences } = view();
    const ids = new Set(licences.map((licence) => licence.key));
    for (const entry of groups.flatMap((group) => group.entries ?? [])) {
      for (const part of entry.licence) if (part.key) expect(ids.has(part.key)).toBe(true);
    }
  });

  /*
   * Orbit ships no Creative Commons picture now (#1371 item 18: the Milky Way,
   * its only one, went with galaxy-2k.webp), but the rules for one stay Orbit's
   * and are kept: a work's change note and its licence's own terms pass through
   * unchanged, and its title is in the name the page shows (CC 3.0 section
   * 4(c)). Pinned on a stand-in work, so the rules are not left to the next
   * Creative Commons picture to find out.
   */
  const COMMONS_WORK = {
    name: "A stand-in work, from \"Deep Star Maps 2020\"",
    source: "NASA's Deep Star Maps 2020, from Gaia DR2 data",
    author: "NASA/Goddard Space Flight Center Scientific Visualization Studio; Gaia DR2: ESA/Gaia/DPAC",
    licence: "CC BY-NC 3.0 IGO (commercial use of this picture needs ESA's permission)",
    licenceUrl: "https://creativecommons.org/licenses/by-nc/3.0/igo/",
    sourceUrl: "https://svs.gsfc.nasa.gov/4851",
    changes: "Reduced in size and brought down from HDR (tone-mapped)",
    files: ["flight/world/stand-in.webp"],
  };
  const withCommons = () => creditsView({ pictures: [...CREDITS, COMMONS_WORK], fonts: FONTS, sidecars: SIDECARS, libraries: LIBRARIES });

  it("keeps a Creative Commons work's change note and its licence's own terms exactly as credits.js gives them", () => {
    const entry = withCommons().groups[0].entries?.find((one) => one.name.startsWith("A stand-in work"));
    expect(entry?.changes).toBe(COMMONS_WORK.changes);
    expect(entry?.licence[0].text).toMatch(/commercial use of this picture needs ESA's permission/);
    expect(withCommons().groups[0].entries?.filter((one) => one.changes)).toHaveLength(CREDITS.filter((credit) => credit.changes).length + 1);
  });

  it("draws a work's change note on the page as \"changed: ...\" (Credit.svelte, rendered)", async () => {
    /* The row is a .svelte file and this suite has no Svelte plugin, so it is
       compiled for the server here, written to a temporary folder, and
       rendered with the stand-in's entry. */
    const web = createRequire(path.resolve(import.meta.dirname, "../../web/package.json"));
    const compile = await svelteCompile({ recipes: ["named"] });
    const { render } = web("svelte/server");
    const groupUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../web/src/lib/about/group.js")).href;
    const serverUrl = pathToFileURL(web.resolve("svelte/internal/server")).href;
    const source = readFileSync(path.resolve(import.meta.dirname, "../../web/src/routes/about/Credit.svelte"), "utf8");
    const code = compile(source, { generate: "server", filename: "Credit.svelte" }).js.code
      .replace("'svelte/internal/server'", JSON.stringify(serverUrl))
      .replace('"$lib/about/group.js"', JSON.stringify(groupUrl));
    const dir = mkdtempSync(path.join(tmpdir(), "orbit-credit-"));
    try {
      const file = path.join(dir, "Credit.mjs");
      writeFileSync(file, code);
      // chunk-inputs: web/src/routes/about/Credit.svelte web/src/lib/about/group.js pnpm-lock.yaml
      const { default: Credit } = await import(/* @vite-ignore */ pathToFileURL(file).href);
      const entry = withCommons().groups[0].entries?.find((one) => one.name.startsWith("A stand-in work"));
      const { body } = render(Credit, { props: { entry } });
      expect(body).toContain(`<small>changed: ${COMMONS_WORK.changes}</small>`);
      const plain = withCommons().groups[0].entries?.find((one) => !one.changes);
      expect(plain).toBeDefined();
      expect(render(Credit, { props: { entry: plain } }).body).not.toContain("changed:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names each Creative Commons work by its title in the name the page shows (CC 3.0 section 4(c))", () => {
    const cc = [...CREDITS, COMMONS_WORK].filter((credit) => /^CC /.test(credit.licence));
    expect(cc).toContain(COMMONS_WORK);
    for (const credit of cc) {
      const entry = withCommons().groups[0].entries?.find((one) => one.id === `credit-${slug(credit.name)}`);
      expect(entry?.name, credit.name).toMatch(/"[^"]+"/);
    }
  });

  it("draws the strip A to Z, linking only the letters that have entries", () => {
    const { letters } = view();
    expect(letters.map((one) => one.letter).join("")).toBe("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    expect(letters.filter((one) => one.id).map((one) => one.letter)).toEqual(["B", "D", "N", "Z"]);
    expect(letters.find((one) => one.letter === "N")?.id).toBe("libraries-n");
  });

  it("with no bill of materials, counts the libraries as unknown and links no letter", () => {
    const { groups, letters, licences } = view(null);
    expect(groups[2]).toMatchObject({ title: "Libraries", count: null, entries: null });
    expect(letters.every((one) => one.id === null)).toBe(true);
    // Pictures, fonts and sidecars still carry their licences.
    expect(licences.map((licence) => licence.key)).toContain("GPL-2.0-only");
    expect(licences.map((licence) => licence.key)).not.toContain("MPL-2.0");
  });
});

describe("licence expressions and the bill of materials (#1256)", () => {
  it("splits an SPDX expression into linked ids and plain words", () => {
    expect(licencePartsOf("(MIT OR Apache-2.0)")).toEqual([
      { text: "MIT", key: "MIT" }, { text: " or " }, { text: "Apache-2.0", key: "Apache-2.0" },
    ]);
    expect(licencePartsOf("Apache-2.0 WITH LLVM-exception")).toEqual([
      { text: "Apache-2.0 WITH LLVM-exception", key: "Apache-2.0 WITH LLVM-exception" },
    ]);
    expect(licencePartsOf("")).toEqual([{ text: "licence not stated" }]);
    expect(licencePartsOf("NOASSERTION")).toEqual([{ text: "licence not stated" }]);
    expect(spdxUrl("EUPL-1.1+")).toBe("https://spdx.org/licenses/EUPL-1.1.html");
  });

  it("reads an SPDX document's packages, dropping supplier labels and non-web sources", () => {
    expect(librariesOf({
      packages: [
        { name: "jose", versionInfo: "6.2.12", licenseDeclared: "MIT", supplier: "Person: Filip Skokan", homepage: "https://github.com/panva/jose" },
        { name: "left-pad", versionInfo: "1.3.0", licenseDeclared: "NOASSERTION", supplier: "NOASSERTION", homepage: "NOASSERTION" },
        { name: "broken" },
      ],
    })).toEqual([
      { name: "jose", version: "6.2.12", licence: "MIT", author: "Filip Skokan", source: "https://github.com/panva/jose", kind: "npm" },
      { name: "left-pad", version: "1.3.0", licence: "NOASSERTION", author: "", source: "https://www.npmjs.com/package/left-pad", kind: "npm" },
    ]);
    expect(librariesOf({})).toBeNull();
    expect(librariesOf(null)).toBeNull();
  });

  it("tells an apk library from an npm one and links it to pkgs.alpinelinux.org (#1781)", () => {
    const purl = (locator) => [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: locator }];
    const [apk, npm] = librariesOf({
      packages: [
        { name: "poppler-utils", versionInfo: "24.10.0-r2", licenseDeclared: "GPL-2.0-or-later", supplier: "NOASSERTION", homepage: "NOASSERTION",
          externalRefs: purl("pkg:apk/alpine/poppler-utils@24.10.0-r2?arch=x86_64&distro=alpine-3.21.3") },
        { name: "jose", versionInfo: "6.2.12", licenseDeclared: "MIT", supplier: "NOASSERTION", homepage: "NOASSERTION",
          externalRefs: purl("pkg:npm/jose@6.2.12") },
      ],
    });
    expect(apk.kind).toBe("apk");
    expect(apk.source).toContain("pkgs.alpinelinux.org");
    expect(apk.source).not.toContain("npmjs.com");
    expect(npm.kind).toBe("npm");
    expect(npm.source).toBe("https://www.npmjs.com/package/jose");
  });

  it("makes ids from plain slugs", () => {
    expect(slug("@napi-rs/canvas-1.0.9")).toBe("napi-rs-canvas-1-0-9");
    expect(slug("CC BY-NC 3.0 IGO (commercial use…)")).toBe("cc-by-nc-3-0-igo-commercial-use");
  });
});

describe("the hand-kept credits match what ships (#1256)", () => {
  const compose = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");

  it("names each sidecar at the tag docker-compose.yml pins", () => {
    for (const sidecar of SIDECARS) {
      const block = compose.split(/\n  (?=[a-z])/).find((one) => one.startsWith(`${sidecar.service}:`));
      expect(block, `${sidecar.service} is a compose service`).toBeDefined();
      expect(block).toMatch(new RegExp(`\\n    image: ${sidecar.image.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}@sha256:`));
    }
  });

  it("names each font the bundled licence file is written for", () => {
    const collector = readFileSync(new URL("../../web/scripts/collect-font-licences.mjs", import.meta.url), "utf8");
    for (const font of FONTS) expect(collector).toContain(`"${font.package}"`);
  });

  it("credits pictures that are really shipped", () => {
    for (const file of CREDITS.flatMap((credit) => credit.files)) {
      expect(existsSync(new URL(`../../web/static/${file}`, import.meta.url)), file).toBe(true);
    }
  });
});

describe("a sidecar's version on card 1 (#1256)", () => {
  const compose = readFileSync(new URL("../../docker-compose.yml", import.meta.url), "utf8");
  /** The tag docker-compose.yml itself pins for a service, read from the file, not from credits.js. */
  const composeTag = (service) => {
    const block = compose.split(/\n  (?=[a-z])/).find((one) => one.startsWith(`${service}:`));
    return /\n    image: [^\s@]+:([^\s@]+)@sha256:/.exec(block ?? "")?.[1];
  };
  const SERVICES = { postgres: "orbit-db", tika: "orbit-tika", clamav: "orbit-clamav", ollama: "orbit-ollama" };

  it("shows the sidecar's own answer when it gave one", () => {
    expect(sidecarVersionOf({ id: "tika", state: "running", version: "4.1.0" }, SIDECARS))
      .toEqual({ kind: "live", text: "4.1.0" });
  });

  it("falls back to the tag the compose file pins, marked as pinned, when the call failed", () => {
    for (const id of Object.keys(SERVICES)) {
      const shown = sidecarVersionOf({ id, state: "running", version: null }, SIDECARS);
      expect(composeTag(SERVICES[id]), `${id} is pinned in compose`).toBeDefined();
      expect(shown).toEqual({ kind: "pinned", text: composeTag(SERVICES[id]) });
    }
  });

  it("says 'not known' only when neither a version nor a pin exists", () => {
    expect(sidecarVersionOf({ id: "tika", state: "running", version: null }, []))
      .toEqual({ kind: "unknown", text: "not known" });
    expect(sidecarVersionOf({ id: "mystery", state: "running", version: null }, SIDECARS))
      .toEqual({ kind: "unknown", text: "not known" });
  });

  it("keeps 'not running' for a sidecar that is off, whatever is pinned", () => {
    expect(sidecarVersionOf({ id: "ollama", state: "off", version: null }, SIDECARS))
      .toEqual({ kind: "off", text: "not running" });
  });
});

describe("#1781 system packages (creditsView)", () => {
  const npm = (name, extra = {}) => ({ name, version: "1.0.0", licence: "MIT", author: "", source: `https://www.npmjs.com/package/${name}`, kind: "npm", ...extra });
  const apk = (name, extra = {}) => ({ name, version: "2.1-r0", licence: "GPL-2.0-only", author: "", source: `https://pkgs.alpinelinux.org/package/v3.22/main/x86_64/${name}`, kind: "apk", ...extra });
  const MIXED = [npm("zod"), apk("busybox"), npm("axios"), apk("zlib"), apk("openssl", { licence: "Apache-2.0" }), apk("ffmpeg")];
  const mixed = () => creditsView({ pictures: CREDITS, fonts: FONTS, sidecars: SIDECARS, libraries: MIXED });
  const group = (id, v = mixed()) => v.groups.find((g) => g.id === id);

  it("#1781 system packages: puts the group after Libraries and before Sidecar images", () => {
    expect(mixed().groups.map((g) => g.id)).toEqual([
      "credits-pictures", "credits-fonts", "credits-libraries", "credits-system-packages", "credits-sidecars",
    ]);
    expect(group("credits-system-packages")?.title).toBe("System packages");
  });

  it("#1781 system packages: lists the apk entries A-Z by name with the count", () => {
    const g = group("credits-system-packages");
    expect(g?.count).toBe(4);
    expect(g?.entries?.map((e) => e.name)).toEqual(["busybox", "ffmpeg", "openssl", "zlib"]);
  });

  it("#1781 system packages: Libraries keeps only npm entries", () => {
    const g = group("credits-libraries");
    expect(g?.count).toBe(2);
    expect(g?.entries?.map((e) => e.name)).toEqual(["axios", "zod"]);
  });

  it("#1781 system packages: the letter index is built from npm entries only", () => {
    const byLetter = Object.fromEntries(mixed().letters.map((l) => [l.letter, l.id]));
    expect(byLetter.A).not.toBeNull();
    expect(byLetter.Z).not.toBeNull();
    // b, f, o only start apk packages.
    expect(byLetter.B).toBeNull();
    expect(byLetter.F).toBeNull();
    expect(byLetter.O).toBeNull();
  });

  it("#1781 system packages: with no bill of materials the count and entries are null", () => {
    const g = group("credits-system-packages", view(null));
    expect(g).toBeDefined();
    expect(g?.count).toBeNull();
    expect(g?.entries).toBeNull();
  });

  it("#1781 system packages: an apk package's licences count in the Licences list", () => {
    const users = Object.fromEntries(mixed().licences.map((l) => [l.key, l.users]));
    const base = Object.fromEntries(view([]).licences.map((l) => [l.key, l.users]));
    // busybox, zlib and ffmpeg (apk) on top of the hand-kept entries.
    expect(users["GPL-2.0-only"]).toBe((base["GPL-2.0-only"] ?? 0) + 3);
    // openssl (apk) on top of the hand-kept entries.
    expect(users["Apache-2.0"]).toBe((base["Apache-2.0"] ?? 0) + 1);
  });

  it("#1781 system packages: each apk entry keeps its version and pkgs.alpinelinux.org link", () => {
    const entry = group("credits-system-packages")?.entries?.find((e) => e.name === "busybox");
    expect(entry?.version).toBe("2.1-r0");
    expect(entry?.sourceUrl).toBe("https://pkgs.alpinelinux.org/package/v3.22/main/x86_64/busybox");
    expect(entry?.sourceHost).toBe("pkgs.alpinelinux.org");
  });
});

describe("#1848 W-F1 apk source link", () => {
  const purlRef = (locator) => [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: locator }];
  const apkSource = (name, locator, homepage = "NOASSERTION") => {
    const [one] = librariesOf({
      packages: [{ name, versionInfo: "1.0-r0", licenseDeclared: "MIT", supplier: "NOASSERTION", homepage, externalRefs: purlRef(locator) }],
    });
    return one;
  };
  const search = "https://pkgs.alpinelinux.org/packages";

  it("links a community package (ffmpeg) to the package search, not a /main/ page", () => {
    const one = apkSource("ffmpeg", "pkg:apk/alpine/ffmpeg@6.1.2-r1?arch=x86_64&distro=alpine-3.22.1");
    expect(one.source).toBe(`${search}?name=ffmpeg&branch=v3.22&arch=x86_64`);
    expect(one.source).not.toContain("/main/");
    expect(one.source).not.toContain("/community/");
    expect(one.kind).toBe("apk");
  });

  it("keeps a real arch such as aarch64", () => {
    const one = apkSource("ffmpeg", "pkg:apk/alpine/ffmpeg@6.1.2-r1?arch=aarch64&distro=alpine-3.21.3");
    expect(one.source).toBe(`${search}?name=ffmpeg&branch=v3.21&arch=aarch64`);
  });

  it("maps noarch to x86_64", () => {
    const one = apkSource("tzdata", "pkg:apk/alpine/tzdata@2025b-r0?arch=noarch&distro=alpine-3.22.1");
    expect(one.source).toBe(`${search}?name=tzdata&branch=v3.22&arch=x86_64`);
  });

  it("uses x86_64 when the arch qualifier is missing", () => {
    const one = apkSource("tzdata", "pkg:apk/alpine/tzdata@2025b-r0?distro=alpine-3.22.1");
    expect(one.source).toBe(`${search}?name=tzdata&branch=v3.22&arch=x86_64`);
  });

  it("uses the edge branch when the distro qualifier is missing", () => {
    const one = apkSource("ffmpeg", "pkg:apk/alpine/ffmpeg@6.1.2-r1?arch=x86_64");
    expect(one.source).toBe(`${search}?name=ffmpeg&branch=edge&arch=x86_64`);
  });

  it("URL-encodes a name that needs it", () => {
    const one = apkSource("c++-lib", "pkg:apk/alpine/c%2B%2B-lib@1.0-r0?arch=x86_64&distro=alpine-3.22.1");
    expect(one.source).toBe(`${search}?name=${encodeURIComponent("c++-lib")}&branch=v3.22&arch=x86_64`);
    expect(one.source).toContain("name=c%2B%2B-lib");
    expect(one.source).not.toContain("/main/");
  });

  it("lets an http(s) homepage win", () => {
    const one = apkSource("ffmpeg", "pkg:apk/alpine/ffmpeg@6.1.2-r1?arch=x86_64&distro=alpine-3.22.1", "https://ffmpeg.org/");
    expect(one.source).toBe("https://ffmpeg.org/");
    expect(one.kind).toBe("apk");
  });

  it("leaves an npm package linked to npmjs.com", () => {
    const [one] = librariesOf({
      packages: [{ name: "jose", versionInfo: "6.2.12", licenseDeclared: "MIT", supplier: "NOASSERTION", homepage: "NOASSERTION", externalRefs: purlRef("pkg:npm/jose@6.2.12") }],
    });
    expect(one.source).toBe("https://www.npmjs.com/package/jose");
    expect(one.kind).toBe("npm");
  });
});
