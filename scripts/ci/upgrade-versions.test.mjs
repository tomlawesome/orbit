import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import * as upgradeVersions from "./upgrade-versions.mjs";
import {
  UPGRADE_FROM_COUNT,
  manifestListLines,
  stableReleases,
  tagsBefore,
  upgradeMatrixNeeded,
  upgradeSlots,
} from "./upgrade-versions.mjs";

/*
 * scripts/ci/upgrade-versions.mjs (#1661) picks the old releases the upgrade
 * matrix updates from and decides whether the matrix runs at all. The pure
 * functions are tested with literal tag lists; the CLI is run in a throwaway
 * git repository so the `KEY=value` contract and the #1597 fail-safe are
 * pinned end to end.
 *
 * Assumed shapes (the issue does not spell them out): stableReleases returns
 * an array of tag strings, newest first; upgradeSlots returns an object keyed
 * by slot name ("latest-1" ...) with "" for an empty slot (#1661 spec additions);
 * upgradeMatrixNeeded returns a boolean.
 */
const script = join(dirname(fileURLToPath(import.meta.url)), "upgrade-versions.mjs");

const slotNames = Array.from({ length: UPGRADE_FROM_COUNT }, (_, index) => `latest-${index + 1}`);
const envName = (slot) => `ORBIT_UPGRADE_SLOT_${slot.toUpperCase().replaceAll("-", "_")}`;

describe("UPGRADE_FROM_COUNT", () => {
  it("is today's value of three (owner answer 40a)", () => {
    expect(UPGRADE_FROM_COUNT).toBe(3);
  });
});

describe("stableReleases", () => {
  it("returns plain vMAJOR.MINOR.PATCH tags newest first, by version not by text", () => {
    const tags = ["v0.3.9", "v0.3.10", "v0.3.2", "v0.2.11"];
    expect(stableReleases({ tags, retractedTags: [] })).toEqual([
      "v0.3.10",
      "v0.3.9",
      "v0.3.2",
      "v0.2.11",
    ]);
  });

  it("drops suffixed, malformed and non-version tags", () => {
    const tags = ["v0.3.5", "v0.4.0-rc.1", "v0.4.0-alpha", "latest", "preview", "0.3.4", "v0.3", "v0.3.4+build"];
    expect(stableReleases({ tags, retractedTags: [] })).toEqual(["v0.3.5"]);
  });

  it("returns an array of tag strings", () => {
    const result = stableReleases({ tags: ["v0.3.5", "v0.3.4"], retractedTags: [] });
    expect(Array.isArray(result)).toBe(true);
    expect(result.every((tag) => typeof tag === "string")).toBe(true);
  });

  it("drops retracted tags", () => {
    const tags = ["v1.2.0", "v0.3.5", "v1.0.0"];
    expect(stableReleases({ tags, retractedTags: ["v1.0.0", "v1.2.0"] })).toEqual(["v0.3.5"]);
  });

  it("returns nothing for no tags", () => {
    expect(stableReleases({ tags: [], retractedTags: [] })).toEqual([]);
  });
});

describe("tagsBefore (#2107)", () => {
  it("drops only the named tag, so the release's own tag is not a stable predecessor", () => {
    const tags = ["v1.3.0", "v1.2.5", "v1.2.4"];
    expect(stableReleases({ tags: tagsBefore(tags, "v1.3.0"), retractedTags: [] })).toEqual(["v1.2.5", "v1.2.4"]);
    expect(tagsBefore(tags, "v9.9.9")).toEqual(tags);
  });
});

describe("upgradeSlots", () => {
  const tags = ["v0.3.1", "v0.3.2", "v0.3.3", "v0.3.4", "v0.3.5", "v0.4.0-rc.1"];

  it("fills latest-1 to latest-N with the N newest stable tags", () => {
    const slots = upgradeSlots({ tags, retractedTags: [], count: UPGRADE_FROM_COUNT });
    const newest = stableReleases({ tags, retractedTags: [] });
    for (const [index, slot] of slotNames.entries()) {
      expect(slots[slot]).toBe(newest[index]);
    }
  });

  it("gives today's three slots: v0.3.5, v0.3.4, v0.3.3 with v1.x retracted", () => {
    const today = ["v0.3.0", "v0.3.1", "v0.3.2", "v0.3.3", "v0.3.4", "v0.3.5", "v1.0.0", "v1.1.0", "v1.2.0"];
    const slots = upgradeSlots({
      tags: today,
      retractedTags: ["v1.0.0", "v1.1.0", "v1.2.0"],
      count: 3,
    });
    expect(slots["latest-1"]).toBe("v0.3.5");
    expect(slots["latest-2"]).toBe("v0.3.4");
    expect(slots["latest-3"]).toBe("v0.3.3");
    expect(slots["latest-4"]).toBeUndefined();
  });

  it("skips a retracted tag and takes the next one down", () => {
    const slots = upgradeSlots({ tags, retractedTags: ["v0.3.5"], count: UPGRADE_FROM_COUNT });
    expect(slots["latest-1"]).toBe("v0.3.4");
    expect(Object.values(slots)).not.toContain("v0.3.5");
  });

  it("leaves the missing slots empty when there are fewer tags than N", () => {
    const slots = upgradeSlots({ tags: ["v0.3.5"], retractedTags: [], count: UPGRADE_FROM_COUNT });
    expect(slots["latest-1"]).toBe("v0.3.5");
    for (const slot of slotNames.slice(1)) {
      expect(slots[slot]).toBe("");
    }
  });

  it("returns an object keyed latest-k", () => {
    const slots = upgradeSlots({ tags: ["v0.3.5"], retractedTags: [], count: UPGRADE_FROM_COUNT });
    expect(Array.isArray(slots)).toBe(false);
    expect(Object.keys(slots)).toEqual(slotNames);
  });

  it("leaves every slot empty when there are no stable tags", () => {
    const slots = upgradeSlots({ tags: ["v0.4.0-rc.1"], retractedTags: [], count: UPGRADE_FROM_COUNT });
    for (const slot of slotNames) {
      expect(slots[slot]).toBe("");
    }
  });

  it("reads the slot count from the argument, which callers take from the constant", () => {
    const many = ["v0.1.0", "v0.1.1", "v0.1.2", "v0.1.3", "v0.1.4", "v0.1.5"];
    const count = UPGRADE_FROM_COUNT + 1;
    const slots = upgradeSlots({ tags: many, retractedTags: [], count });
    expect(slots[`latest-${count}`]).toBe(many[many.length - count]);
    expect(slots[`latest-${count + 1}`]).toBeUndefined();
  });
});

// #2113: v0.3.8's own backup refuses every started deployment (#1838), so
// v0.3.8 is a blocked starting release: an update from it goes through
// v0.3.10 first. Blocked releases are left out of updateFrom (no older release
// takes the slot) and kept in releases. Assumed shape (the issue names no
// identifier): an exported list BLOCKED_STARTING_RELEASES of { tag, reason }.
describe("BLOCKED_STARTING_RELEASES (#2113)", () => {
  it("names v0.3.8, with #1838 as the reason, and nothing else", () => {
    // Read off the namespace so a missing export fails this case only.
    const blocked = upgradeVersions.BLOCKED_STARTING_RELEASES;
    expect(Array.isArray(blocked)).toBe(true);
    expect(blocked.map((entry) => entry.tag)).toEqual(["v0.3.8"]);
    expect(blocked[0].reason).toContain("#1838");
  });

  // #2113 note 86732: the signed manifest carries each blocked release's stop,
  // so the list names it rather than any reader working it out.
  it("names v0.3.10 as v0.3.8's stop", () => {
    const blocked = upgradeVersions.BLOCKED_STARTING_RELEASES;
    expect(blocked.find((entry) => entry.tag === "v0.3.8")?.stop).toBe("v0.3.10");
  });

  it("gives every entry a stop that is not itself blocked and is 1-3 releases newer than its tag in the sorted stable list", () => {
    // The stable releases up to the stop, as the repository has them.
    const stable = stableReleases({
      tags: ["v0.3.0", "v0.3.1", "v0.3.2", "v0.3.3", "v0.3.4", "v0.3.5", "v0.3.6", "v0.3.7", "v0.3.8", "v0.3.9", "v0.3.10"],
      retractedTags: [],
    });
    for (const { tag, stop } of upgradeVersions.BLOCKED_STARTING_RELEASES) {
      expect(stop, tag).toMatch(/^v\d+\.\d+\.\d+$/u);
      expect(upgradeVersions.isBlockedStartingRelease(stop), `${tag}'s stop ${stop}`).toBe(false);
      const distance = stable.indexOf(tag) - stable.indexOf(stop);
      expect(stable.indexOf(stop), `${stop} is a stable release`).toBeGreaterThanOrEqual(0);
      expect(distance, `${tag} -> ${stop}`).toBeGreaterThanOrEqual(1);
      expect(distance, `${tag} -> ${stop}`).toBeLessThanOrEqual(UPGRADE_FROM_COUNT);
    }
  });
});

describe("the installer's copy of UPGRADE_FROM_COUNT (#2113)", () => {
  // install.sh picks a refusal's stop from the window each manifest spans,
  // blocked releases included; it cannot read this module.
  it("is install.sh's update_path_window", () => {
    const installer = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "install.sh"), "utf8");
    expect(/^update_path_window=(\d+)$/mu.exec(installer)?.[1]).toBe(String(UPGRADE_FROM_COUNT));
  });
});

describe("isBlockedStartingRelease and updateFromList (#2113)", () => {
  it("names a blocked release and nothing else", () => {
    expect(upgradeVersions.isBlockedStartingRelease("v0.3.8")).toBe(true);
    for (const tag of ["v0.3.7", "v0.3.9", "v0.3.10", "", "v0.3.8-rc1"]) expect(upgradeVersions.isBlockedStartingRelease(tag)).toBe(false);
  });

  it("is the newest UPGRADE_FROM_COUNT releases minus blocked ones, the list the manifest writes", () => {
    const releases = ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7"];
    expect(upgradeVersions.updateFromList(releases)).toEqual(["v0.3.10", "v0.3.9"]);
    expect(upgradeVersions.updateFromList(["v0.3.12", "v0.3.11", "v0.3.10", "v0.3.9"])).toEqual(["v0.3.12", "v0.3.11", "v0.3.10"]);
    expect(upgradeVersions.updateFromList([])).toEqual([]);
  });
});

describe("manifestListLines (#1667, #2113)", () => {
  const parse = (lines) => JSON.parse(`{${lines.join("\n").replace(/,$/u, "")}}`);

  it("keeps the newest UPGRADE_FROM_COUNT releases in updateFrom when none is blocked", () => {
    const releases = ["v0.3.7", "v0.3.6", "v0.3.5", "v0.3.4"];
    // #2113 note 86732: blockedFrom is {} when no blocked release is in releases.
    expect(parse(manifestListLines(releases))).toEqual({ updateFrom: ["v0.3.7", "v0.3.6", "v0.3.5"], releases, blockedFrom: {} });
  });

  it("leaves a blocked release out of updateFrom with no older one in its place: v0.3.11's updateFrom is v0.3.10, v0.3.9", () => {
    const releases = ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6"];
    expect(parse(manifestListLines(releases)).updateFrom).toEqual(["v0.3.10", "v0.3.9"]);
  });

  it("keeps the blocked release in releases", () => {
    const releases = ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6"];
    expect(parse(manifestListLines(releases)).releases).toEqual(releases);
  });

  // updateFromList alone: these releases lack v0.3.8's stop, so the writer
  // (manifestListLines) refuses them outright (see the stop-has-left test).
  it("drops a blocked release from the middle of the window too", () => {
    const releases = ["v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6"];
    expect(upgradeVersions.updateFromList(releases)).toEqual(["v0.3.9", "v0.3.7"]);
  });

  // #2113 note 86732: one line right after releases, mapping each blocked tag
  // still in releases to its stop; {} when there is none.
  it("writes blockedFrom on one line right after releases: v0.3.11's lists", () => {
    expect(manifestListLines(["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7"])).toEqual([
      '  "updateFrom": ["v0.3.10", "v0.3.9"],',
      '  "releases": ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7"],',
      '  "blockedFrom": {"v0.3.8": "v0.3.10"},',
    ]);
  });

  it("keeps the blocked release's stop once it has left the updateFrom window: v0.3.12's lists", () => {
    const releases = ["v0.3.11", "v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6", "v0.3.5"];
    expect(parse(manifestListLines(releases))).toEqual({
      updateFrom: ["v0.3.11", "v0.3.10", "v0.3.9"],
      releases,
      blockedFrom: { "v0.3.8": "v0.3.10" },
    });
    expect(manifestListLines(releases)[2]).toBe('  "blockedFrom": {"v0.3.8": "v0.3.10"},');
  });

  it("writes blockedFrom as {} when no blocked release is in releases", () => {
    expect(manifestListLines(["v0.3.7", "v0.3.6"])).toEqual([
      '  "updateFrom": ["v0.3.7", "v0.3.6"],',
      '  "releases": ["v0.3.7", "v0.3.6"],',
      '  "blockedFrom": {},',
    ]);
    expect(manifestListLines([])[2]).toBe('  "blockedFrom": {},');
  });
});

// #2113 review finding: install.sh refuses every update from a manifest whose
// blockedFrom names a stop missing from that manifest's releases, so the
// writer must refuse to produce one.
describe("a blocked release whose stop has left releases (#2113)", () => {
  const stopless = ["v0.3.11", "v0.3.9", "v0.3.8", "v0.3.7"];

  it("blockedFromMap throws, naming the blocked tag and the missing stop", () => {
    expect(() => upgradeVersions.blockedFromMap(stopless)).toThrow(Error);
    expect(() => upgradeVersions.blockedFromMap(stopless)).toThrow(/v0\.3\.8/u);
    expect(() => upgradeVersions.blockedFromMap(stopless)).toThrow(/v0\.3\.10/u);
  });

  it("manifestListLines throws for the same releases", () => {
    expect(() => manifestListLines(stopless)).toThrow(Error);
  });

  it("blockedFromMap maps the blocked tag to its stop when both are in releases", () => {
    expect(upgradeVersions.blockedFromMap(["v0.3.11", "v0.3.10", "v0.3.9", "v0.3.8"])).toEqual({ "v0.3.8": "v0.3.10" });
  });

  it("blockedFromMap is {} when the blocked tag is absent, whatever else is missing", () => {
    expect(upgradeVersions.blockedFromMap(["v0.3.11", "v0.3.10", "v0.3.9"])).toEqual({});
    expect(upgradeVersions.blockedFromMap(["v0.3.11", "v0.3.9"])).toEqual({});
  });
});

describe("upgradeMatrixNeeded", () => {
  const hits = [
    "scripts/install.sh",
    "scripts/configure.sh",
    "scripts/installer-ui.sh",
    "scripts/configuration.sh",
    "scripts/configuration-defaults.sh",
    ".env-orbit.example",
    "docker-compose.yml",
    "docker-compose.override.yml",
    "docker-compose.test.yml",
    "src/db/migrations/0001_init.sql",
    "src/db/migrations/meta/_journal.json",
    "src/lib/install-orchestrator.ts",
    "src/lib/install-orchestrator/plan.ts",
    "src/server/archive-slot.ts",
    "src/server/http/router.ts",
    "drizzle/0001_init.sql",
  ];

  it.each(hits)("is true when %s changed", (path) => {
    expect(upgradeMatrixNeeded([path])).toBe(true);
  });

  it.each([
    "README.md",
    "docs/adr/0001.md",
    "src/app/page.tsx",
    "src/lib/other.ts",
    "scripts/ci/channel-name.sh",
    "launcher/main.go",
    "launcher/pin.json",
    "src/db/schema.ts",
    ".gitlab-ci.yml",
    "src/server.ts",
    "web/src/server/x.ts",
    "docs/src/server/x.md",
    "web/drizzle/x.sql",
  ])("is false when only %s changed", (path) => {
    expect(upgradeMatrixNeeded([path])).toBe(false);
  });

  it("is true when one path among many matches", () => {
    expect(upgradeMatrixNeeded(["README.md", "src/app/page.tsx", "scripts/install.sh"])).toBe(true);
  });

  it("returns a boolean", () => {
    expect(typeof upgradeMatrixNeeded(["scripts/install.sh"])).toBe("boolean");
    expect(typeof upgradeMatrixNeeded(["README.md"])).toBe("boolean");
  });

  it("is false for an empty change list", () => {
    expect(upgradeMatrixNeeded([])).toBe(false);
  });
});

describe("upgrade-versions.mjs CLI", { timeout: 60_000 }, () => {
  const cleanups = [];
  afterEach(() => {
    while (cleanups.length > 0) {
      rmSync(cleanups.pop(), { recursive: true, force: true });
    }
  });

  function git(cwd, ...args) {
    const result = spawnSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
      { cwd, encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout;
  }

  function commitFile(repo, path, content) {
    const full = join(repo, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    git(repo, "add", "-A");
    git(repo, "commit", "-m", `change ${path}`);
  }

  // A repository with one commit per tag, in order, then `after` changes on top.
  function makeRepo({ tags, after = [] }) {
    const repo = mkdtempSync(join(tmpdir(), "orbit-upgrade-versions-"));
    cleanups.push(repo);
    git(repo, "init", "-q", "-b", "main");
    commitFile(repo, "README.md", "start\n");
    for (const tag of tags) {
      commitFile(repo, "README.md", `at ${tag}\n`);
      git(repo, "tag", tag);
    }
    for (const path of after) {
      commitFile(repo, path, `changed ${path}\n`);
    }
    return repo;
  }

  function run(cwd) {
    const result = spawnSync("node", [script], { cwd, encoding: "utf8" });
    const env = Object.fromEntries(
      result.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    return { ...result, env };
  }

  const releaseTags = ["v0.3.3", "v0.3.4", "v0.3.5"];

  it("prints the exact KEY=value lines, in order, for a readable diff that touches nothing relevant", () => {
    const repo = makeRepo({
      tags: [...releaseTags, "v1.2.0", "v0.4.0-rc.1"].sort(),
      after: ["docs/notes.md"],
    });
    // v1.2.0 is in the repository's retracted list; v0.4.0-rc.1 has a suffix.
    const result = run(repo);
    expect(result.status).toBe(0);
    const expected = [
      "ORBIT_UPGRADE_MATRIX=false",
      "ORBIT_UPGRADE_LAUNCHER=false",
      "ORBIT_UPGRADE_SINCE=v0.3.5",
      ...slotNames.map((slot, index) => `${envName(slot)}=${["v0.3.5", "v0.3.4", "v0.3.3"][index] ?? ""}`),
    ];
    expect(result.stdout.trimEnd().split("\n")).toEqual(expected);
  });

  it("emits one SLOT line per slot, uppercased with - changed to _", () => {
    const repo = makeRepo({ tags: releaseTags });
    const result = run(repo);
    expect(result.env[envName("latest-1")]).toBe("v0.3.5");
    expect(Object.keys(result.env).filter((key) => key.startsWith("ORBIT_UPGRADE_SLOT_"))).toEqual(
      slotNames.map(envName),
    );
    expect(envName("latest-1")).toBe("ORBIT_UPGRADE_SLOT_LATEST_1");
  });

  it("prints an empty value for each missing slot", () => {
    const repo = makeRepo({ tags: ["v0.3.5"] });
    const result = run(repo);
    expect(result.stdout).toContain("ORBIT_UPGRADE_SLOT_LATEST_1=v0.3.5\n");
    for (const slot of slotNames.slice(1)) {
      expect(result.stdout).toContain(`${envName(slot)}=\n`);
    }
  });

  it("runs the matrix when a trigger path changed since the newest stable tag", () => {
    const repo = makeRepo({ tags: releaseTags, after: ["docs/notes.md", "src/db/migrations/0042_add.sql"] });
    const result = run(repo);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("true");
    expect(result.env.ORBIT_UPGRADE_SINCE).toBe("v0.3.5");
  });

  it("ignores trigger paths changed before the newest stable tag", () => {
    const repo = makeRepo({ tags: [] });
    commitFile(repo, "scripts/install.sh", "old\n");
    git(repo, "tag", "v0.3.5");
    commitFile(repo, "docs/notes.md", "later\n");
    expect(run(repo).env.ORBIT_UPGRADE_MATRIX).toBe("false");
  });

  it("turns only the launcher cell on when launcher/pin.json alone changed", () => {
    const repo = makeRepo({ tags: releaseTags, after: ["launcher/pin.json"] });
    const result = run(repo);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("false");
    expect(result.env.ORBIT_UPGRADE_LAUNCHER).toBe("true");
  });

  it("turns both on for an installer change (LAUNCHER = MATRIX or pin changed)", () => {
    const repo = makeRepo({ tags: releaseTags, after: ["scripts/install.sh"] });
    const result = run(repo);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("true");
    expect(result.env.ORBIT_UPGRADE_LAUNCHER).toBe("true");
  });

  it("turns both on when only a src/server/ file changed since the newest tag (#2152)", () => {
    const repo = makeRepo({ tags: releaseTags, after: ["src/server/http/router.ts"] });
    const result = run(repo);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("true");
    expect(result.env.ORBIT_UPGRADE_LAUNCHER).toBe("true");
  });

  it("turns both on when only a drizzle/ file changed since the newest tag (#2152)", () => {
    const repo = makeRepo({ tags: releaseTags, after: ["drizzle/0001_init.sql"] });
    const result = run(repo);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("true");
    expect(result.env.ORBIT_UPGRADE_LAUNCHER).toBe("true");
  });

  it("turns both on when the installer and pin.json both changed", () => {
    const repo = makeRepo({ tags: releaseTags, after: ["scripts/install.sh", "launcher/pin.json"] });
    const result = run(repo);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("true");
    expect(result.env.ORBIT_UPGRADE_LAUNCHER).toBe("true");
  });

  it("fails safe to true when the repository has no tags", () => {
    const repo = makeRepo({ tags: [], after: ["docs/notes.md"] });
    const result = run(repo);
    expect(result.status).toBe(0);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("true");
    expect(result.env.ORBIT_UPGRADE_LAUNCHER).toBe("true");
    expect(result.env.ORBIT_UPGRADE_SINCE ?? "").toBe("");
    for (const slot of slotNames) {
      expect(result.env[envName(slot)]).toBe("");
    }
  });

  it("fails safe to true when only retracted and suffixed tags exist", () => {
    const repo = makeRepo({ tags: ["v0.4.0-rc.1", "v1.0.0"], after: ["docs/notes.md"] });
    expect(run(repo).env.ORBIT_UPGRADE_MATRIX).toBe("true");
  });

  describe("--is-blocked (#2113, the upgrade cell)", () => {
    const isBlocked = (tag) => spawnSync("node", [script, "--is-blocked", tag], { encoding: "utf8" });

    it("exits 0 and prints the reason for a blocked starting release", () => {
      const result = isBlocked("v0.3.8");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("#1838");
    });

    it("exits 1 and prints nothing for any other release", () => {
      for (const tag of ["v0.3.9", "v0.3.10", ""]) {
        const result = isBlocked(tag);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
      }
    });
  });

  describe("--check-update-from (#2113)", () => {
    // #2113 note 86732: the signed manifest also carries blockedFrom, which the
    // check compares with the list; undefined leaves the field out.
    function check(repo, updateFrom, blockedFrom = {}) {
      const manifest = join(repo, "orbit-release-manifest.json");
      writeFileSync(manifest, JSON.stringify({ updateFrom, releases: [], ...(blockedFrom === undefined ? {} : { blockedFrom }) }));
      return spawnSync("node", [script, "--check-update-from", manifest], { cwd: repo, encoding: "utf8" });
    }
    const blockedTags = ["v0.3.6", "v0.3.7", "v0.3.8", "v0.3.9", "v0.3.10"];

    it("accepts an updateFrom that leaves the blocked v0.3.8 out", () => {
      const result = check(makeRepo({ tags: blockedTags }), ["v0.3.10", "v0.3.9"], { "v0.3.8": "v0.3.10" });
      expect(result.status, result.stderr).toBe(0);
    });

    it("refuses an updateFrom that still lists the blocked v0.3.8", () => {
      const result = check(makeRepo({ tags: blockedTags }), ["v0.3.10", "v0.3.9", "v0.3.8"]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("updateFrom");
    });

    it("refuses an updateFrom that puts an older release in the blocked one's place", () => {
      const result = check(makeRepo({ tags: blockedTags }), ["v0.3.10", "v0.3.9", "v0.3.7"]);
      expect(result.status).not.toBe(0);
    });

    it("still accepts the newest three when none is blocked", () => {
      const result = check(makeRepo({ tags: releaseTags }), ["v0.3.5", "v0.3.4", "v0.3.3"]);
      expect(result.status, result.stderr).toBe(0);
    });

    describe("blockedFrom (#2113 note 86732)", () => {
      const v0312Tags = ["v0.3.5", "v0.3.6", "v0.3.7", "v0.3.8", "v0.3.9", "v0.3.10", "v0.3.11"];
      const v0312UpdateFrom = ["v0.3.11", "v0.3.10", "v0.3.9"];

      it.each([
        ["it is {} while v0.3.8 is in releases", {}],
        ["it names another stop for v0.3.8", { "v0.3.8": "v0.3.9" }],
        ["it names a release the list does not block as well", { "v0.3.8": "v0.3.10", "v0.3.7": "v0.3.9" }],
        ["the field is missing", undefined],
      ])("refuses v0.3.11's manifest when %s", (_name, blockedFrom) => {
        const result = check(makeRepo({ tags: blockedTags }), ["v0.3.10", "v0.3.9"], blockedFrom);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("blockedFrom");
      });

      it("accepts v0.3.12's manifest, whose blockedFrom keeps v0.3.8 after it left the window", () => {
        const result = check(makeRepo({ tags: v0312Tags }), v0312UpdateFrom, { "v0.3.8": "v0.3.10" });
        expect(result.status, result.stderr).toBe(0);
      });

      it("refuses v0.3.12's manifest when its blockedFrom is {}", () => {
        const result = check(makeRepo({ tags: v0312Tags }), v0312UpdateFrom, {});
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("blockedFrom");
      });

      it("refuses a blockedFrom entry when no blocked release is in the tags", () => {
        const result = check(makeRepo({ tags: releaseTags }), ["v0.3.5", "v0.3.4", "v0.3.3"], { "v0.3.3": "v0.3.5" });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("blockedFrom");
      });
    });
  });

  describe("--manifest-lists (#2113 note 86732)", () => {
    it("prints the blockedFrom line right after releases", () => {
      const repo = makeRepo({ tags: ["v0.3.6", "v0.3.7", "v0.3.8", "v0.3.9", "v0.3.10"] });
      const result = spawnSync("node", [script, "--manifest-lists"], { cwd: repo, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        '  "updateFrom": ["v0.3.10", "v0.3.9"],',
        '  "releases": ["v0.3.10", "v0.3.9", "v0.3.8", "v0.3.7", "v0.3.6"],',
        '  "blockedFrom": {"v0.3.8": "v0.3.10"},',
      ]);
    });
  });

  it("fails safe to true when the diff cannot be read (not a git repository)", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-upgrade-versions-nogit-"));
    cleanups.push(dir);
    const result = run(dir);
    expect(result.env.ORBIT_UPGRADE_MATRIX).toBe("true");
    expect(result.env.ORBIT_UPGRADE_LAUNCHER).toBe("true");
  });
});
