/*
 * What an upgrade cell's reuse key is made of (#2152). Two runs of a cell with
 * the same key tested the same thing, so the later one may stand on the earlier
 * one's pass. scripts/ci/upgrade-cells-gate.mjs computes and looks up the keys.
 *
 * The key holds every tracked path except KEY_DENIED, so a path nobody thought
 * about is in it: a missing input would be a wrong skip, an unneeded one only
 * costs a run. An entry may be denied only when .dockerignore keeps the file out
 * of the image and no cell script reads it; upgrade-cell-key.test.mjs holds the
 * list to both.
 */
import { createHash } from "node:crypto";

export const KEY_DENIED = Object.freeze(["docs/**", "*.md", ".github/**", "**/*.test.ts", "**/*.test.tsx"]);

/* `**` crosses folders, `*` does not; every other character is itself. */
const asPattern = (glob) => new RegExp(
  `^${glob.replaceAll(/\*\*\/|\*\*|\*|[.+?^${}()|[\]\\]/gu, (part) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*" })[part] ?? `\\${part}`)}$`,
  "u",
);
const DENIED = KEY_DENIED.map(asPattern);

/** Whether a tracked path is left out of the key. */
export function deniedPath(path) {
  return DENIED.some((pattern) => pattern.test(path));
}

const SHAPES = ["plain", "mail", "secrets-file", "oidc", "all-keys"];

/* The four that prove one code path each on the release's own image: on a merge
   request into preview they stand only on a pass from a merge request into preview. */
const ALWAYS = new Set([
  "upgrade_cell-latest-1-plain",
  "upgrade_cell_rollback-latest-1-rollback",
  "upgrade_cell_two_hop-latest-3-plain",
  "upgrade_cell_launcher-latest-1-launcher",
]);

/** Every upgrade cell job of .gitlab-ci.yml; `name` is GitLab's name for the job. */
export const UPGRADE_CELLS = Object.freeze([
  ...["latest-1", "latest-2"].flatMap((slot) => SHAPES.map((shape) => ["upgrade_cell", slot, shape])),
  ...SHAPES.map((shape) => ["upgrade_cell_two_hop", "latest-3", shape]),
  ["upgrade_cell_rollback", "latest-1", "rollback"],
  ["upgrade_cell_rollback", "latest-3", "rollback"],
  ["upgrade_cell_launcher", "latest-1", "launcher"],
].map(([job, slot, shape]) => {
  const id = `${job}-${slot}-${shape}`;
  const name = job === "upgrade_cell_launcher" ? job : `${job}: [${slot}, ${shape}]`;
  return Object.freeze({ id, job, name, slot, shape, always: ALWAYS.has(id) });
}));

/**
 * The cell's key: SHA-256 over the cell, every slot's release and commit, the
 * release list and every tracked path not denied. Throws on a path holding a
 * newline, which could stand for another path's line.
 */
export function upgradeCellKey({ job, slot, shape }, { slots, releases, entries }) {
  const inputs = entries
    .filter(({ path }) => !deniedPath(path))
    .map(({ mode, oid, path }) => {
      if (path.includes("\n")) throw new Error("a tracked path holds a newline");
      return { bytes: Buffer.from(path), line: `input ${mode} ${oid} ${path}` };
    })
    .sort((left, right) => Buffer.compare(left.bytes, right.bytes));
  const lines = [
    "upgrade-cell-key 1",
    `cell ${job} ${slot} ${shape}`,
    ...slots.map((entry) => `slot ${entry.slot} ${entry.tag} ${entry.commit}`),
    `releases ${releases.join(" ")}`,
    ...inputs.map(({ line }) => line),
  ];
  return createHash("sha256").update(`${lines.join("\n")}\n`).digest("hex");
}
