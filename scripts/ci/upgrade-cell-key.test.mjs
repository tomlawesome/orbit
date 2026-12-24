import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { KEY_DENIED, UPGRADE_CELLS, deniedPath, upgradeCellKey } from "./upgrade-cell-key.mjs";

/*
 * What an upgrade cell's reuse key is made of (#2152 part 1), from the
 * specification alone. A cell may stand on an earlier pass only when its key
 * is equal, so a key that misses an input is a wrong skip.
 *
 * THE WHOLE CONTRACT of part 1 (the other files' tests point here).
 *
 * 1. scripts/ci/upgrade-cell-key.mjs
 *    UPGRADE_CELLS   the 18 cells, each { id, job, name, slot, shape, always }.
 *                    id is `<job>-<slot>-<shape>`; name is GitLab's job name;
 *                    the launcher cell is latest-1, shape launcher. `always`
 *                    marks the four that on a merge request into preview stand
 *                    only on a pass from a merge request into preview.
 *    KEY_DENIED      the deny-list, exactly as the specification writes it.
 *    deniedPath(p)   whether a tracked path is left out of the key.
 *    upgradeCellKey(cell, { slots, releases, entries })
 *                    lower-case hex SHA-256 of these lines, each ended by \n:
 *                      upgrade-cell-key 1
 *                      cell <job> <slot> <shape>
 *                      slot <slot> <tag> <commit>       one per slot, in order
 *                      releases <tags, space separated, newest first>
 *                      input <mode> <object id> <path>  every path not denied,
 *                                                       sorted by path (bytes)
 *                    slots: [{ slot, tag, commit }]; entries: [{ mode, oid, path }].
 *
 * 2. scripts/ci/upgrade-cells-gate.mjs keeps run({ env, argv, fetchImpl, cwd,
 *    log }) and updateRelevant(). It writes one line per cell to argv[0]:
 *      <id>=run <key, or - when it cannot be computed>
 *      <id>=skip <key> <job id> <pipeline id> <commit> <job url> <docker version>
 *    and logs one line per cell. Nothing is added to classify.env.
 *
 * 3. scripts/ci/upgrade-cell-verdict.sh <job> <slot> <shape>, in the cell job:
 *    reads .orbit-upgrade/gate.env and compares the Docker version with
 *    `dockerd --version` of the job's own image, before the daemon starts.
 *    Exit 0 means skip (the SKIP line printed and written); ANY other exit
 *    means run, so a crash runs the cell.
 *
 * 4. scripts/ci/upgrade-cell-record.sh <job> <slot> <shape>, the job's last
 *    step: only after a PASS line, writes upgrade-cells/<slot>-<shape>.json
 *      { key, job, pipeline, commit, line, time, docker }
 *    and uploads the same JSON as package upgrade-cell-pass, version <key>,
 *    file <id>.json. Never fails the job. The copy in the job's own artefacts
 *    is what the gate believes; the package only says where to look.
 *
 * 5. The cell scripts refuse the UPGRADE_CELL_* test overrides when CI is set:
 *    FAIL, assertion=test-override-refused, naming the variable, nothing run.
 */

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const oid = (digit) => digit.repeat(40);
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const cell = (id) => {
  const found = UPGRADE_CELLS.find((entry) => entry.id === id);
  expect(found, `no cell ${id}`).toBeDefined();
  return found;
};

const inputs = () => ({
  slots: [
    { slot: "latest-1", tag: "v0.3.12", commit: oid("1") },
    { slot: "latest-2", tag: "v0.3.11", commit: oid("2") },
    { slot: "latest-3", tag: "v0.3.10", commit: oid("3") },
  ],
  releases: ["v0.3.12", "v0.3.11", "v0.3.10", "v0.3.9"],
  entries: [
    { mode: "100644", oid: oid("a"), path: "Dockerfile" },
    { mode: "100644", oid: oid("b"), path: "launcher/pin.json" },
    { mode: "100755", oid: oid("c"), path: "scripts/backup.sh" },
  ],
});

describe("the cells", () => {
  const FIVE = ["plain", "mail", "secrets-file", "oidc", "all-keys"];
  const expected = [
    ...["latest-1", "latest-2"].flatMap((slot) => FIVE.map((shape) => ["upgrade_cell", slot, shape])),
    ...FIVE.map((shape) => ["upgrade_cell_two_hop", "latest-3", shape]),
    ["upgrade_cell_rollback", "latest-1", "rollback"],
    ["upgrade_cell_rollback", "latest-3", "rollback"],
    ["upgrade_cell_launcher", "latest-1", "launcher"],
  ];

  it("lists all eighteen, so none is left without a verdict", () => {
    expect(UPGRADE_CELLS.map(({ job, slot, shape }) => [job, slot, shape].join(" ")).sort()).toEqual(expected.map((row) => row.join(" ")).sort());
    for (const { id, job, slot, shape } of UPGRADE_CELLS) expect(id).toBe(`${job}-${slot}-${shape}`);
  });

  it("names each job as GitLab does, or a real pass would never be found", () => {
    for (const { job, name, slot, shape } of UPGRADE_CELLS) {
      expect(name).toBe(job === "upgrade_cell_launcher" ? job : `${job}: [${slot}, ${shape}]`);
    }
  });

  it("marks exactly the four that always run on the promotion", () => {
    expect(UPGRADE_CELLS.filter(({ always }) => always).map(({ id }) => id).sort()).toEqual([
      "upgrade_cell-latest-1-plain",
      "upgrade_cell_launcher-latest-1-launcher",
      "upgrade_cell_rollback-latest-1-rollback",
      "upgrade_cell_two_hop-latest-3-plain",
    ]);
  });
});

describe("the key", () => {
  // The specification's lines, written out by hand.
  const LINES = [
    "upgrade-cell-key 1",
    "cell upgrade_cell latest-1 mail",
    `slot latest-1 v0.3.12 ${oid("1")}`,
    `slot latest-2 v0.3.11 ${oid("2")}`,
    `slot latest-3 v0.3.10 ${oid("3")}`,
    "releases v0.3.12 v0.3.11 v0.3.10 v0.3.9",
    `input 100644 ${oid("a")} Dockerfile`,
    `input 100644 ${oid("b")} launcher/pin.json`,
    `input 100755 ${oid("c")} scripts/backup.sh`,
    "",
  ].join("\n");
  const MAIL = "upgrade_cell-latest-1-mail";
  const keyOf = (change = () => {}, id = MAIL) => {
    const value = inputs();
    change(value);
    return upgradeCellKey(cell(id), value);
  };

  it("is the SHA-256 of the specification's lines", () => {
    expect(keyOf()).toBe(sha256(LINES));
  });

  it("does not depend on the order the paths arrive in", () => {
    expect(keyOf((value) => value.entries.reverse())).toBe(sha256(LINES));
  });

  it("is different for every cell, so no cell stands on another's pass", () => {
    expect(new Set(UPGRADE_CELLS.map(({ id }) => keyOf(undefined, id))).size).toBe(18);
  });

  it.each([
    ["Dockerfile", (v) => { v.entries[0].oid = oid("d"); }],
    ["launcher/pin.json", (v) => { v.entries[1].oid = oid("d"); }],
    ["scripts/backup.sh", (v) => { v.entries[2].oid = oid("d"); }],
    ["a file's mode", (v) => { v.entries[2].mode = "100644"; }],
    ["a file's name", (v) => { v.entries[2].path = "scripts/backup2.sh"; }],
    ["a file being removed", (v) => { v.entries.pop(); }],
    ["a new file nobody listed", (v) => { v.entries.push({ mode: "100644", oid: oid("e"), path: "some/new/thing.bin" }); }],
    ["this cell's own slot tag", (v) => { v.slots[0].tag = "v0.3.13"; }],
    ["another slot's tag", (v) => { v.slots[2].tag = "v0.3.8"; }],
    ["the commit a slot's tag points at", (v) => { v.slots[1].commit = oid("9"); }],
    ["a release added to the list", (v) => { v.releases.push("v0.3.8"); }],
    ["a release retracted from the list", (v) => { v.releases.pop(); }],
    ["the order of the release list", (v) => { v.releases.reverse(); }],
  ])("changes for %s", (_name, change) => {
    expect(keyOf(change)).toMatch(/^[0-9a-f]{64}$/u);
    expect(keyOf(change)).not.toBe(keyOf());
  });

  it.each(["CHANGELOG.md", "README.md", "docs/releases/v0.3.13.md", "docs/adr/0052.md", ".github/workflows/x.yml", "src/lib/a.test.ts", "web/src/b.test.tsx"])(
    "does not change for %s, or a release-notes commit would rerun everything",
    (path) => {
      expect(keyOf((value) => value.entries.push({ mode: "100644", oid: oid("e"), path }))).toBe(keyOf());
    },
  );
});

describe("the deny-list", () => {
  it("is exactly the specification's five entries", () => {
    expect([...KEY_DENIED].sort()).toEqual(["*.md", "**/*.test.ts", "**/*.test.tsx", ".github/**", "docs/**"].sort());
  });

  it.each(["CHANGELOG.md", "AGENTS.md", "docs/a.md", "docs/deep/b.png", ".github/workflows/a.yml", "a.test.ts", "src/x/a.test.ts", "web/src/a.test.tsx"])(
    "denies %s",
    (path) => {
      expect(deniedPath(path)).toBe(true);
    },
  );

  // Near misses: each one denied would be an input the key silently drops.
  it.each([
    "launcher/README.md", "src/docs/a.ts", "docsx/a", ".githubx/a", ".gitlab-ci.yml", ".dockerignore", "scripts/ci/upgrade-cell.test.mjs",
    "src/a.test.tsx.snap", "src/atest.ts", "src/latest.ts", "scripts/install.sh", "scripts/update-and-start.sh", "scripts/backup.sh", "Dockerfile",
    "package.json", "pnpm-lock.yaml", "drizzle/0001_x.sql", "tests/oidc/Dockerfile", "scripts/retracted-tags.json", "a.mdx",
  ])("keeps %s in the key", (path) => {
    expect(deniedPath(path)).toBe(false);
  });
});

/*
 * An entry may be denied only when the file cannot reach the image and no cell
 * script reads it. The deny-list is tied to the real files here, so taking a
 * line out of .dockerignore, or a cell script starting to read docs/, fails.
 */
describe("the deny-list against the real files", () => {
  const code = (text) => text.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
  // The .dockerignore line that keeps each entry out of the build context.
  const IGNORED_BY = { "docs/**": "docs", "*.md": "/*.md", ".github/**": ".github", "**/*.test.ts": "**/*.test.ts", "**/*.test.tsx": "**/*.test.tsx" };
  const ignore = read(".dockerignore").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));

  it.each(Object.entries(IGNORED_BY))("%s is kept out of the build context by the .dockerignore line %s", (entry, line) => {
    expect(KEY_DENIED).toContain(entry);
    expect(ignore).toContain(line);
  });

  it("every entry has its .dockerignore line named above", () => {
    expect(Object.keys(IGNORED_BY).sort()).toEqual([...KEY_DENIED].sort());
  });

  it("no .dockerignore exception lets a denied path back in", () => {
    const exceptions = ignore.filter((line) => line.startsWith("!")).map((line) => line.slice(1).replace(/^\//u, ""));
    expect(exceptions).toContain(".env-orbit.example"); // the reading above finds exceptions
    for (const path of exceptions) {
      expect(deniedPath(path), path).toBe(false);
      expect(path, "a pattern could re-admit a denied path").not.toMatch(/\*|^docs|^\.github/u);
    }
  });

  it("the Dockerfile copies no denied path by name", () => {
    const sources = code(read("Dockerfile")).replaceAll(/\\\n/gu, " ").split("\n")
      .filter((line) => /^\s*(COPY|ADD)\s/u.test(line) && !/--from=/u.test(line))
      .flatMap((line) => line.trim().split(/\s+/u).slice(1).filter((word) => !word.startsWith("--")).slice(0, -1));
    expect(sources).toContain("drizzle"); // the reading above finds sources
    for (const source of sources) {
      const path = source.replace(/^\.\//u, "");
      expect(deniedPath(path), source).toBe(false);
      expect(path, source).not.toMatch(/^(docs|\.github)\/?$/u);
    }
  });

  it("no cell script reads a denied path", () => {
    const shapes = readdirSync(new URL("./upgrade-shapes/", import.meta.url)).filter((file) => file.endsWith(".sh"));
    expect(shapes).toContain("plain.sh");
    const scripts = [
      "upgrade-cell.sh", "upgrade-cell-rollback.sh", "upgrade-cell-launcher.sh", "upgrade-seed.sh", "write-test-manifest.sh",
      "start-installer-registry.sh", "checkout-launcher-source.sh", "clean-up-installer.sh", ...shapes.map((file) => `upgrade-shapes/${file}`),
    ];
    for (const script of scripts) {
      expect(code(read(`scripts/ci/${script}`)), script).not.toMatch(/\bdocs\/|\.github\/|\b[\w-]+\.md\b|\.test\.tsx?\b/u);
    }
  });
});
