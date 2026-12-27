import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  compareVersions,
  parseVersion,
  repositoryTags,
  retractedTagList,
} from "../calculate-version.mjs";

// How many of the latest releases the upgrade matrix updates from (owner
// answer 40a on #1647). #1667's installer refusal reads the same constant.
export const UPGRADE_FROM_COUNT = 3;

// Blocked starting releases (#2113): a release whose own update cannot work,
// so an update from it goes through `stop` first. Each stays in the
// manifest's `releases` and is left out of `updateFrom`, with no older release
// in its place; the manifest's `blockedFrom` maps it to its stop (note 86732)
// and the installer names that stop when it refuses. Not a retraction:
// retracted tags leave both lists (scripts/retracted-tags.json).
export const BLOCKED_STARTING_RELEASES = Object.freeze([
  Object.freeze({
    tag: "v0.3.8",
    stop: "v0.3.10",
    reason: "#1838: its own backup refuses every started deployment (previews/ is missing from its allow-list), so the update's backup and any rollback onto it fail",
  }),
]);

const BLOCKED_TAGS = new Set(BLOCKED_STARTING_RELEASES.map(({ tag }) => tag));

/** Whether an update may not start from this release (#2113). */
export function isBlockedStartingRelease(tag) {
  return BLOCKED_TAGS.has(tag);
}

/** The manifest's updateFrom: the newest UPGRADE_FROM_COUNT releases minus blocked ones (#1667, #2113). */
export function updateFromList(releases) {
  return releases.slice(0, UPGRADE_FROM_COUNT).filter((tag) => !isBlockedStartingRelease(tag));
}

// Paths whose change can alter what an update does (#1661). Matched like
// classify-changed-paths.mjs: anchored regexes over repo-relative paths.
export const UPGRADE_MATRIX_PATTERNS = Object.freeze([
  /^scripts\/install\.sh$/u,
  /^scripts\/configure\.sh$/u,
  /^scripts\/installer-ui\.sh$/u,
  /^scripts\/configuration[^/]*\.sh$/u,
  /^\.env-orbit\.example$/u,
  /^docker-compose[^/]*\.yml$/u,
  /^src\/db\/migrations\//u,
  /^drizzle\//u,
  /^src\/server\//u,
  /^src\/lib\/install-orchestrator\.ts$/u,
  /^src\/lib\/install-orchestrator\//u,
]);

// The launcher pin: a change arms the launcher upgrade cell.
export const LAUNCHER_PIN = "launcher/pin.json";

/** Plain vMAJOR.MINOR.PATCH tags that are not retracted, newest first. */
export function stableReleases({ tags, retractedTags }) {
  const retracted = new Set(retractedTags);
  return tags
    .filter((tag) => !retracted.has(tag) && parseVersion(tag) !== null)
    .sort((left, right) => compareVersions(parseVersion(right), parseVersion(left)));
}

/** The tag list without `tag`: the stable tags as they were before that release's own tag (#2107). */
export function tagsBefore(tags, tag) {
  return tags.filter((candidate) => candidate !== tag);
}

/** `latest-1` .. `latest-count`; a slot with no release is "". */
export function upgradeSlots({ tags, retractedTags, count }) {
  const releases = stableReleases({ tags, retractedTags });
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`latest-${index + 1}`, releases[index] ?? ""]),
  );
}

export function upgradeMatrixNeeded(changedPaths) {
  return changedPaths.some((path) => UPGRADE_MATRIX_PATTERNS.some((pattern) => pattern.test(path)));
}

function changedSince(tag) {
  const output = execFileSync("git", ["diff", "--name-only", `${tag}..HEAD`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return output.split(/\r?\n/u).filter(Boolean);
}

/**
 * The manifest's blockedFrom (#2113 note 86732): each blocked release still in `releases` mapped to its stop.
 * Throws when a stop has left `releases`: install.sh refuses every update from such a manifest, so it is never written.
 */
export function blockedFromMap(releases) {
  const present = new Set(releases);
  const blocked = BLOCKED_STARTING_RELEASES.filter(({ tag }) => present.has(tag));
  for (const { tag, stop } of blocked) {
    if (!present.has(stop)) {
      throw new Error(`blocked release ${tag} names stop ${stop}, which is not in releases; drop ${tag} or pick a listed stop`);
    }
  }
  return Object.fromEntries(blocked.map(({ tag, stop }) => [tag, stop]));
}

/** The manifest's one-line lists (#1667) newest first, then blockedFrom on one line (#2113). */
export function manifestListLines(releases) {
  const quote = (list) => `[${list.map((tag) => `"${tag}"`).join(", ")}]`;
  const map = Object.entries(blockedFromMap(releases))
    .map(([tag, stop]) => `"${tag}": "${stop}"`)
    .join(", ");
  return [
    `  "updateFrom": ${quote(updateFromList(releases))},`,
    `  "releases": ${quote(releases)},`,
    `  "blockedFrom": {${map}},`,
  ];
}

/** Whether a manifest's blockedFrom equals the expected map, key order aside. */
export function sameBlockedFrom(actual, expected) {
  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
  const keys = Object.keys(actual);
  return keys.length === Object.keys(expected).length && keys.every((key) => actual[key] === expected[key]);
}

/** `--manifest-lists`: unlike the matrix, unreadable tags are an error here. */
function printManifestLists() {
  const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const releases = stableReleases({
    tags: repositoryTags(process.cwd()),
    retractedTags: retractedTagList(repositoryRoot),
  });
  process.stdout.write(`${manifestListLines(releases).join("\n")}\n`);
}

/**
 * `--check-update-from <manifest> [--before <tag>]`: the signed `updateFrom` must be the newest
 * releases now, minus blocked ones, and `blockedFrom` their stops (promote_stable). With `--before`,
 * that one tag is left out of the tag list: a rerun (#2065) re-validates against the state before
 * its own tag (#2107).
 */
function checkUpdateFrom(manifestPath, before) {
  const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const tags = repositoryTags(process.cwd());
  const releases = stableReleases({
    tags: before === undefined ? tags : tagsBefore(tags, before),
    retractedTags: retractedTagList(repositoryRoot),
  });
  const expected = updateFromList(releases);
  const expectedBlocked = blockedFromMap(releases);
  const { updateFrom, blockedFrom } = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(updateFrom) || updateFrom.join() !== expected.join()) {
    const when = before === undefined ? "now" : `before ${before}`;
    const why = before === undefined ? "the tag set or the blocked list moved after the manifest was signed" : `the manifest does not describe the stable tags from before ${before}`;
    process.stderr.write(
      `the release manifest's updateFrom (${JSON.stringify(updateFrom ?? null)}) is not the newest stable releases ${when}, less any blocked starting release (${JSON.stringify(expected)}); ${why}\n`,
    );
    process.exitCode = 1;
  }
  if (!sameBlockedFrom(blockedFrom, expectedBlocked)) {
    const why = before === undefined ? "the tag set or the blocked list moved after the manifest was signed" : `the manifest does not describe the stable tags from before ${before}`;
    process.stderr.write(
      `the release manifest's blockedFrom (${JSON.stringify(blockedFrom ?? null)}) is not each blocked starting release in the tags mapped to its stop (${JSON.stringify(expectedBlocked)}); ${why}\n`,
    );
    process.exitCode = 1;
  }
}

function runCli() {
  const [flag, manifestPath, ...rest] = process.argv.slice(2);
  if (flag === "--manifest-lists") return printManifestLists();
  if (flag === "--check-update-from") {
    let before;
    if (rest[0] === "--before") {
      before = rest[1];
      if (!before) {
        process.stderr.write("--before needs a tag\n");
        process.exitCode = 2;
        return;
      }
    }
    return checkUpdateFrom(manifestPath, before);
  }
  // `--is-blocked <tag>` (#2113, the upgrade cell): exit 0 and print the reason when blocked, else exit 1.
  if (flag === "--is-blocked") {
    const entry = BLOCKED_STARTING_RELEASES.find(({ tag }) => tag === manifestPath);
    if (entry) process.stdout.write(`${entry.reason}\n`);
    process.exitCode = entry ? 0 : 1;
    return;
  }
  const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  const retractedTags = retractedTagList(repositoryRoot);
  let tags = [];
  try {
    tags = repositoryTags(process.cwd());
  } catch {
    // No readable tags: the slots stay empty and the matrix runs.
  }
  const slots = upgradeSlots({ tags, retractedTags, count: UPGRADE_FROM_COUNT });
  const since = stableReleases({ tags, retractedTags })[0] ?? "";

  // Fail safe (#1597): an unreadable diff runs everything.
  let matrix = true;
  let launcher = true;
  if (since) {
    try {
      const changed = changedSince(since);
      matrix = upgradeMatrixNeeded(changed);
      launcher = matrix || changed.includes(LAUNCHER_PIN);
    } catch {
      // keep the fail-safe values
    }
  }

  const lines = [
    `ORBIT_UPGRADE_MATRIX=${matrix}`,
    `ORBIT_UPGRADE_LAUNCHER=${launcher}`,
    `ORBIT_UPGRADE_SINCE=${since}`,
    ...Object.entries(slots).map(
      ([slot, tag]) => `ORBIT_UPGRADE_SLOT_${slot.toUpperCase().replaceAll("-", "_")}=${tag}`,
    ),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli();
}
