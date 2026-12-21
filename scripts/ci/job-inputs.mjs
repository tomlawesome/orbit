#!/usr/bin/env node
/*
 * The reuse key each candidate job is compared on (ADR-0028, #1060 slice 3).
 *
 * A pipeline that reruns a job which passed on the same thing is spending a
 * runner slot to learn nothing. What "the same thing" means is the whole of
 * ADR-0028: a job stands on an earlier pass when the artefact it tests is the
 * same artefact, proven by content, and everything else it reads is unchanged,
 * proven by hashing the whole checkout minus only the paths proven to reach the
 * job through that artefact.
 *
 * Three axes, per ADR-0028 section 1, combined into one key per job:
 *
 *   - Artefact axis. For the six image-running jobs, the image content ID
 *     `build_image` computes (scripts/ci/image-content-id.sh) and hands on in
 *     build.env. A job with no artefact axis leaves it empty.
 *   - Checkout axis. The hash of the whole checkout minus that job's
 *     deny-list in job-inputs.json. The default is everything: only an entry
 *     there can narrow it, and an entry is admissible only for a path the job
 *     reaches through its artefact or not at all.
 *   - Definition axis. The job's own definition (#1546, amending ADR-0028):
 *     its top-level block of `.gitlab-ci.yml` plus every block it reaches
 *     through `*anchor` references and `extends:`, the global `default`,
 *     `variables`, `workflow`, `stages` and `include` blocks, comments and
 *     blank lines dropped; the `scripts/ci/**` files that text names,
 *     followed through the scripts' code lines (a comment is prose); and the reuse machinery
 *     (`definition` in job-inputs.json). A change to one job's YAML reruns
 *     that job and nothing else. ADR-0028 first hashed the whole file and
 *     rejected "only the job's own YAML" because anchors make the block
 *     boundary meaningless; following the anchors is what makes it sound.
 *     `pipelineOwned` names the paths this axis owns; a job marked
 *     `definitionCoversPipeline` drops them from its checkout axis, so a CI
 *     edit reaches its key through this axis alone. `fast`, `fast_coverage`, `fast_checks` and
 *     `fast_docker` are not marked: their suites read the pipeline file and every ci
 *     script, so any CI edit still reruns them.
 *
 * This replaces #898's allow-list of globs. That version could only be wrong
 * by omission and silently: a file a job read but nobody had declared left the
 * hash still and reused a stale pass. Here omission costs a rerun instead.
 *
 * Two levels of hash rather than one, because the axes are not known at the
 * same moment. `classify` knows the checkout and the definition before
 * anything has been built, so it publishes a *source key* per job; the image
 * content ID exists only after `build_image`, which combines the two into the
 * job's final key. A job with no artefact axis has its final key from
 * `classify` directly. Concatenating hashes rather than their inputs is the
 * only difference from the ADR's "a SHA-256 over their concatenation", and it
 * is what lets the artefact arrive late.
 *
 * The exact serialisation is pinned here and in job-inputs.test.mjs, so two
 * callers cannot disagree about it: newline-terminated fields, in order, with
 * a version marker first. Change the marker whenever the shape changes and
 * every key moves at once, which is the safe direction.
 *
 * The checkout hash is over `path<TAB>blob-sha` lines from `git ls-tree -r
 * HEAD`, sorted by path -- the tree, never the working directory, so an
 * artefact an earlier job left behind cannot change the answer. Blob shas
 * rather than file contents because Git has already hashed every file, and a
 * rename or a mode-only change still moves the line it sits on.
 *
 * CLI:
 *   node scripts/ci/job-inputs.mjs keys [--tree FILE] [--config FILE]
 *       ORBIT_SOURCE_<JOB>=<source key> for every job, and
 *       ORBIT_INPUTS_<JOB>=<key> for the jobs whose key is already final,
 *       the chunk jobs of ci/chunks-manifest.yml (or --manifest FILE) included.
 *   node scripts/ci/job-inputs.mjs paths <job> [--tree FILE] [--config FILE]
 *       the paths that job's key covers, one per line -- for checking a
 *       deny-list by eye.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const JOB_INPUTS_PATH = new URL("./job-inputs.json", import.meta.url);

/*
 * The serialisation marker. Every key carries it, so bumping it retires every
 * piece of evidence in the project at once -- which is what a change to the
 * shape of a key has to do, since an old key and a new one would otherwise be
 * compared as equals.
 */
export const KEY_VERSION = "orbit-reuse-key/3";

/* The prefixes `classify` and `build_image` write and every job's gate reads. */
export const INPUTS_PREFIX = "ORBIT_INPUTS_";
export const SOURCE_PREFIX = "ORBIT_SOURCE_";
export const REUSE_PREFIX = "ORBIT_REUSE_";

/*
 * A job name as an environment-variable suffix: `build_image` ->
 * `BUILD_IMAGE`. Anything that is not a letter or a digit becomes `_`, so a
 * job name a dotenv key could not carry cannot silently produce an invalid
 * line.
 */
export function variableSuffix(job) {
  return String(job).toUpperCase().replaceAll(/[^A-Z0-9]/gu, "_");
}

export function inputsVariable(job) {
  return `${INPUTS_PREFIX}${variableSuffix(job)}`;
}

export function sourceVariable(job) {
  return `${SOURCE_PREFIX}${variableSuffix(job)}`;
}

export function readConfig(source = JOB_INPUTS_PATH) {
  return JSON.parse(readFileSync(source, "utf8"));
}

export function jobNames(config) {
  return Object.keys(config.jobs ?? {}).sort();
}

/*
 * The GitLab job names a candidate runs as (#1546). A `parallel:` job is
 * `name 1/N` ... `name N/N`, and the shard is the unit of evidence: one shard's
 * pass never stands for another's, and a change of N orphans the old evidence.
 * An unsharded job is just its own name. `shards` must be a whole number of at
 * least two, since GitLab gives a job without `parallel:` a total of 1.
 */
export function shardNames(config, job) {
  const declared = config.jobs?.[job];
  const shards = declared?.shards;
  if (shards === undefined) return [job];
  if (!Number.isInteger(shards) || shards < 2) {
    throw new Error(`job-inputs.json: ${job} declares shards ${JSON.stringify(shards)}; it must be a whole number of at least 2`);
  }
  return Array.from({ length: shards }, (_, index) => `${job} ${index + 1}/${shards}`);
}

/* The artefact a job is keyed on, or "" when the source is the thing tested. */
export function artefactOf(config, job) {
  const declared = config.jobs?.[job];
  if (!declared) throw new Error(`job-inputs.json declares no job named ${job}`);
  return declared.artefact ?? "";
}

/* The jobs keyed on a given artefact -- `image` is what build_image looks up. */
export function jobsOnArtefact(config, artefact) {
  return jobNames(config).filter((job) => artefactOf(config, job) === artefact);
}

function escapeSegment(segment) {
  return segment.replaceAll(/[.+^${}()|[\]\\]/gu, "\\$&")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]");
}

/*
 * One glob, as an anchored regular expression over a repository-relative path.
 *
 * Segment by segment rather than character by character, because `**` is about
 * path segments and nothing else: `scripts/**\/*.test.mjs` has to match
 * `scripts/a.test.mjs` as well as `scripts/ci/a.test.mjs`, which a naive
 * `**` -> `.*` gets wrong in the first case.
 */
export function globToRegExp(glob) {
  const segments = String(glob).split("/");
  let pattern = "^";
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === "**") {
      pattern += last ? "(?:[^/]+/)*[^/]+" : "(?:[^/]+/)*";
      return;
    }
    pattern += escapeSegment(segment);
    if (!last) pattern += "/";
  });
  return new RegExp(`${pattern}$`, "u");
}

export function matchesGlob(glob, path) {
  return globToRegExp(glob).test(path);
}

/*
 * Whether a list selects a path. Every entry is considered in order, so
 * `docs/**` followed by `!docs/installer-guarantees.md` matches the tree and
 * then takes that one file back out.
 */
export function selects(globs, path) {
  let selected = false;
  for (const glob of globs) {
    if (glob.startsWith("!")) {
      if (matchesGlob(glob.slice(1), path)) selected = false;
    } else if (matchesGlob(glob, path)) {
      selected = true;
    }
  }
  return selected;
}

/* A declared list with any `@group` expanded in place; order is preserved. */
export function resolveList(config, entries) {
  const resolved = [];
  for (const entry of entries ?? []) {
    if (!entry.startsWith("@")) {
      resolved.push(entry);
      continue;
    }
    const group = config.groups?.[entry.slice(1)];
    if (!group) throw new Error(`job-inputs.json names no group ${entry}`);
    resolved.push(...group);
  }
  return resolved;
}

export function denyGlobs(config, job) {
  const declared = config.jobs?.[job];
  if (!declared) throw new Error(`job-inputs.json declares no job named ${job}`);
  return resolveList(config, declared.deny);
}

/*
 * A job's fixed input list, if it declares one rather than a deny-list. No
 * job does today (`sidecar_images`, the only one, is never reused, #1370);
 * the test suite asserts every job returns null, so a fixed list cannot be
 * added unnoticed. Everything takes the whole checkout minus its denials.
 */
export function onlyGlobs(config, job) {
  const declared = config.jobs?.[job];
  if (!declared) throw new Error(`job-inputs.json declares no job named ${job}`);
  return declared.only ? resolveList(config, declared.only) : null;
}

export function definitionGlobs(config) {
  return resolveList(config, config.definition ?? []);
}

/* The paths the definition axis owns. */
export function pipelineOwnedGlobs(config) {
  return resolveList(config, config.pipelineOwned ?? []);
}

/*
 * Whether a job reaches the pipeline file and scripts/ci only through its own
 * definition (`definitionCoversPipeline` in job-inputs.json). The stack jobs
 * do; `fast`, `fast_coverage`, `fast_checks` and `fast_docker` do not, because their suites read the whole
 * pipeline file and every ci script, so for them those paths stay in the
 * checkout axis and any CI edit still reruns them.
 */
export function definitionCoversPipeline(config, job) {
  const declared = config.jobs?.[job];
  if (!declared) throw new Error(`job-inputs.json declares no job named ${job}`);
  return declared.definitionCoversPipeline === true;
}

/* The checkout axis: everything, minus this job's deny-list, and minus the
 * pipeline-owned paths for a job whose definition covers them. */
export function checkoutEntries(config, job, entries) {
  const owned = definitionCoversPipeline(config, job) ? pipelineOwnedGlobs(config) : [];
  const only = onlyGlobs(config, job);
  if (only) return entries.filter((entry) => selects(only, entry.path) && !selects(owned, entry.path));
  const deny = denyGlobs(config, job);
  return entries.filter((entry) => !selects(deny, entry.path) && !selects(owned, entry.path));
}

/* ---- The per-job definition (#1546) ------------------------------------ */

// A path ends on a name character, never on the dot that ends a sentence.
const SCRIPT_PATH = /scripts\/ci\/[A-Za-z0-9_./-]*[A-Za-z0-9_-]/gu;
// What the walk opens to find more ci scripts: the scripts, the compose
// files and the Dockerfiles a job's text names. Only scripts/ci paths are
// hashed here; the rest sit in the checkout axis.
const REFERENCE_PATH = /(?:scripts\/[A-Za-z0-9_./-]*[A-Za-z0-9_-]|compose\/[A-Za-z0-9_./-]*[A-Za-z0-9_-]|docker-compose[A-Za-z0-9_.-]*\.ya?ml|Dockerfile[A-Za-z0-9_.-]*)/gu;
// The character after a token decides whether it is a file name. The
// regexes above stop at the last name character, so `scripts/ci/lib/`
// matches as `scripts/ci/lib` and `scripts/ci/verify-*.sh` as
// `scripts/ci/verify-`: a directory and a glob stem, each then hashed as a
// `missing` file whose arrival would move every key that reaches it. A
// token that runs on into a `/` is a directory; into `*`, `?`, `[`, `{`
// or `$` (directly or after a dot) a pattern or a template that names no
// one file. A dependency scan records literal file names only; the rest
// is the shell's to expand at run time.
const NOT_A_FILE_AFTER = /^\.?[/*?[{$]/u;
function pathTokens(text, pattern) {
  const source = String(text);
  return [...source.matchAll(pattern)]
    .filter((match) => {
      const end = match.index + match[0].length;
      return !NOT_A_FILE_AFTER.test(source.slice(end, end + 2));
    })
    .map((match) => match[0]);
}
// A whole-line comment is prose, not a call. The pipeline file's comments
// are dropped before its paths are read (topLevelBlocks); a followed
// script's are dropped here for the same reason -- one header that spelt
// out the path shapes it matches once carried half of scripts/ci into
// every key. A `# shellcheck source=` directive stays: it names the file
// the next line sources through a variable.
const PROSE_LINE = /^\s*(?:#(?!\s*shellcheck\s+source=)|\/\/|\/\*|\*(?:\s|$))/u;
function codeLines(text) {
  return String(text).split("\n").filter((line) => !PROSE_LINE.test(line)).join("\n");
}
// An anchor or alias follows whitespace or a flow-collection bracket or comma.
const ANCHOR_DEFINITION = /(?<=[\s[{,])&([A-Za-z0-9_-]+)(?![\w-])/gu;
const ANCHOR_REFERENCE = /(?<=[\s[{,])\*([A-Za-z0-9_-]+)(?![\w-])/gu;
// In every job's definition: the global keywords, and `classify`, whose
// outputs (lane, axes) every other job reads from its environment.
const GLOBAL_BLOCKS = ["default", "variables", "workflow", "stages", "include", "classify"];

/*
 * The top-level blocks of a pipeline file, in file order. A block starts at a
 * line whose first character is not a space, `#` or the end of the line and
 * which holds a `:` (a top-level key), and runs to the next such line. Blank
 * and comment lines at column 0 belong to the block they follow. `name` is
 * the key alone (`.needs_gated`, not `.needs_gated: &needs_gated`); `kept` is
 * the block with blank and whole-line comment lines dropped, which is what
 * gets hashed, so a comment-only edit moves nothing.
 */
function topLevelBlocks(ciText) {
  const blocks = [];
  let current = null;
  for (const line of String(ciText).split("\n")) {
    const starts = line.length > 0 && line[0] !== " " && line[0] !== "#" && line[0] !== "\t" && line.includes(":");
    if (starts) {
      current = { name: line.slice(0, line.indexOf(":")).trim(), lines: [] };
      blocks.push(current);
    }
    if (!current) continue;
    current.lines.push(line);
  }
  for (const block of blocks) {
    block.kept = block.lines.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
    block.text = block.kept.join("\n");
    block.anchors = [...block.text.matchAll(ANCHOR_DEFINITION)].map((match) => match[1]);
  }
  return blocks;
}

/* The names an `extends:` in a block points at: a scalar, a flow list, or a
 * block list on the following lines. */
function withoutInlineComment(line) {
  return line.replace(/\s+#.*$/u, "").trim();
}

function extendsTargets(kept) {
  const targets = [];
  kept.forEach((line, index) => {
    const match = /^\s*extends:\s*(.*)$/u.exec(line);
    if (!match) return;
    let value = withoutInlineComment(match[1]);
    if (value.startsWith("[")) {
      // A flow list may run on over several lines until its `]`.
      let next = index + 1;
      while (!value.includes("]") && next < kept.length) value += ` ${withoutInlineComment(kept[next++])}`;
      value.slice(1, value.lastIndexOf("]")).split(",").forEach((item) => targets.push(item.trim()));
    } else if (value !== "") {
      targets.push(value);
    } else {
      for (let next = index + 1; next < kept.length; next += 1) {
        const item = /^\s*-\s*(\S+)/u.exec(withoutInlineComment(kept[next]));
        if (!item) break;
        targets.push(item[1]);
      }
    }
  });
  return targets.map((target) => target.replace(/^["']|["']$/gu, "")).filter((target) => target !== "");
}

/*
 * What a job's definition is: its own block, every block it reaches through
 * `*anchor` references and `extends:` (transitively), and the global blocks;
 * each once, in file order, comments and blank lines gone. `scripts` is every
 * `scripts/ci/...` path that text names, sorted, once each.
 */
export function jobDefinition(ciText, job) {
  const blocks = topLevelBlocks(ciText);
  const byName = new Map();
  const byAnchor = new Map();
  blocks.forEach((block, index) => {
    if (!byName.has(block.name)) byName.set(block.name, index);
    for (const anchor of block.anchors) if (!byAnchor.has(anchor)) byAnchor.set(anchor, index);
  });
  if (!byName.has(job)) throw new Error(`.gitlab-ci.yml has no top-level job named ${job}`);

  const included = new Set();
  const queue = [byName.get(job)];
  for (const global of GLOBAL_BLOCKS) if (byName.has(global)) queue.push(byName.get(global));
  while (queue.length > 0) {
    const index = queue.shift();
    if (included.has(index)) continue;
    included.add(index);
    const block = blocks[index];
    for (const match of block.text.matchAll(ANCHOR_REFERENCE)) {
      if (byAnchor.has(match[1])) queue.push(byAnchor.get(match[1]));
    }
    for (const target of extendsTargets(block.kept)) {
      if (byName.has(target)) queue.push(byName.get(target));
    }
  }
  const text = `${[...included].sort((left, right) => left - right).map((index) => blocks[index].text).join("\n")}\n`;
  const scripts = [...new Set(pathTokens(text, SCRIPT_PATH))].sort();
  const references = [...new Set(pathTokens(text, REFERENCE_PATH))].sort();
  return { text, scripts, references };
}

/*
 * The `scripts/ci/...` paths reachable from `paths` through the files' own
 * text: every script, compose file and Dockerfile named is opened with
 * `readFile(path)` (null, undefined or a throw means the file is not there:
 * a ci path then stays in the list unfollowed) and searched for more, so a
 * `scripts/test-*.sh` or a compose overlay that calls a ci script carries
 * it in. Only the ci paths are returned, sorted, once each; a cycle ends
 * because nothing is visited twice.
 */
export function definitionScripts(paths, readFile) {
  const seen = new Set();
  const queue = [...paths];
  while (queue.length > 0) {
    const path = queue.shift();
    if (seen.has(path)) continue;
    seen.add(path);
    let text;
    try {
      text = readFile(path);
    } catch {
      continue;
    }
    if (typeof text !== "string") continue;
    for (const found of pathTokens(codeLines(text), REFERENCE_PATH)) if (!seen.has(found)) queue.push(found);
  }
  return [...seen].filter((path) => /^scripts\/ci\//u.test(path)).sort();
}

/*
 * One job's definition hash: its definition text, the tree sha of every script
 * it reaches (`missing` for one the tree lacks, so adding it moves the key),
 * and the reuse machinery on the always list.
 */
export function jobDefinitionHash(config, job, entries, { ciText, readFile }) {
  const { text, references } = jobDefinition(ciText, job);
  const shaByPath = new Map(entries.map((entry) => [entry.path, entry.sha]));
  const scriptLines = definitionScripts(references, readFile).map((path) => `${path}\t${shaByPath.get(path) ?? "missing"}`);
  return digestOf([KEY_VERSION, "definition", job, text, scriptLines.join("\n"), hashEntries(definitionEntries(config, entries))]);
}

export function definitionEntries(config, entries) {
  const globs = definitionGlobs(config);
  return entries.filter((entry) => selects(globs, entry.path));
}

/*
 * The hash of a set of entries: sha256 over sorted `path<TAB>sha` lines. Sorted
 * by raw code unit rather than by locale, so two runs on two machines agree.
 */
export function hashEntries(entries) {
  const lines = [...entries]
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((entry) => `${entry.path}\t${entry.sha}\n`);
  return createHash("sha256").update(lines.join(""), "utf8").digest("hex");
}

function digestOf(fields) {
  return createHash("sha256").update(fields.map((field) => `${field}\n`).join(""), "utf8").digest("hex");
}

/*
 * The checkout and definition axes as one value, which is everything a job's
 * key can be known from before anything is built. The job name is in it so two
 * jobs with identical axes still key differently -- belt and braces beside the
 * lookup, which already matches evidence by job name.
 */
export function sourceKey(job, checkoutHash, definitionHash) {
  return digestOf([KEY_VERSION, "source", job, checkoutHash, definitionHash]);
}

/*
 * The whole key: the artefact axis over the source key. `artefact` is "" for a
 * job that tests the source itself, which still goes through this function so
 * that every key in the project has the same shape.
 */
export function compositeKey(job, source, artefact = "") {
  return digestOf([KEY_VERSION, "key", job, artefact, source]);
}

/*
 * Every job's source key, and the final key for those whose artefact axis is
 * empty. The rest get theirs from `build_image`, which is the first place the
 * content ID exists.
 */
export function computeKeys(config, entries, options) {
  const sharedDefinitionHash = options ? null : hashEntries(definitionEntries(config, entries));
  return new Map(jobNames(config).map((job) => {
    const definitionHash = options ? jobDefinitionHash(config, job, entries, options) : sharedDefinitionHash;
    const checkoutHash = hashEntries(checkoutEntries(config, job, entries));
    const source = sourceKey(job, checkoutHash, definitionHash);
    const artefact = artefactOf(config, job);
    return [job, {
      artefact,
      checkout: checkoutHash,
      definition: definitionHash,
      source,
      key: artefact ? null : compositeKey(job, source, ""),
    }];
  }));
}

/* ---- The chunk jobs (#2128, gate 2) ------------------------------------- */

/*
 * The chunk jobs of ci/chunks-jobs.yml are candidates too, until the step-3
 * plan job decides which chunks run; this rule is removed when the step-3 plan
 * job decides (#2128). Each chunk is keyed as `fast` was: the whole checkout,
 * nothing denied, the pipeline file and scripts/ci/** left in the checkout
 * axis (not `definitionCoversPipeline`), and the reuse machinery as the
 * definition axis. Not its own `inputs.paths`: per-chunk keys are step 3's.
 * So a chunk stands on an earlier pass only when the whole tree is identical.
 *
 * The names come from the manifest, read relative to where this runs (as
 * .gitlab-ci.yml is), so a chunk added there is a candidate with no other
 * edit. A chunk is not a top-level job of .gitlab-ci.yml, which is why it has
 * no entry in job-inputs.json and no per-job definition walk.
 */
export const CHUNKS_MANIFEST = "ci/chunks-manifest.yml";

/* The chunk names under `chunks:`, in file order: each `  "name":` line. */
export function chunkNames(text) {
  const names = [];
  let inChunks = false;
  for (const line of String(text).split("\n")) {
    if (/^chunks:\s*(?:#.*)?$/u.test(line)) {
      inChunks = true;
      continue;
    }
    if (!inChunks || /^\s*(?:#.*)?$/u.test(line)) continue;
    if (/^\S/u.test(line)) break;
    const head = /^ {2}("?)([^"\s:#][^"]*)\1:\s*(?:#.*)?$/u.exec(line);
    if (head) names.push(head[2]);
  }
  return names;
}

export function readChunkNames(path = CHUNKS_MANIFEST) {
  return chunkNames(readFileSync(path, "utf8"));
}

/* Every chunk's key: the whole tree, and the reuse machinery. A name that is
 * also a job in job-inputs.json is left to that entry. */
export function computeChunkKeys(config, names, entries) {
  const checkoutHash = hashEntries(entries);
  const definitionHash = hashEntries(definitionEntries(config, entries));
  return new Map(names.filter((name) => !config.jobs?.[name]).map((name) => {
    const source = sourceKey(name, checkoutHash, definitionHash);
    return [name, { artefact: "", checkout: checkoutHash, definition: definitionHash, source, key: compositeKey(name, source, "") }];
  }));
}

/*
 * The lines `classify` publishes. A job whose key is not final yet publishes
 * only its source key: an `ORBIT_INPUTS_` line must always mean "this is the
 * key this job is compared on", or a gate would compare against half a key.
 */
export function formatVariables(keys, shards) {
  const lines = [];
  for (const [job, computed] of keys) {
    lines.push(`${sourceVariable(job)}=${computed.source}`);
    if (computed.key) lines.push(`${inputsVariable(job)}=${computed.key}`);
    /* One key serves every shard of a job, and each shard's gate reads the
       variables of its own full name (#1546). */
    if (computed.key && shards) {
      for (const shard of shards(job)) if (shard !== job) lines.push(`${inputsVariable(shard)}=${computed.key}`);
    }
  }
  return lines.join("\n");
}

/*
 * `git ls-tree -r [-z] HEAD` output as `{ path, sha }` entries.
 *
 * Records are `<mode> <type> <object>\t<path>`, separated by NUL under `-z` and
 * by newline otherwise. `-z` is what the CLI below asks for, because without it
 * Git quotes any path with an unusual byte in it and the quoted form is not the
 * path. Both are accepted so a fixture can be written either way.
 */
export function parseTreeListing(text) {
  return String(text)
    .split(/[\0\n]/u)
    .filter((record) => record.length > 0)
    .map((record) => {
      const tab = record.indexOf("\t");
      if (tab < 0) throw new Error(`unparsable tree record: ${record}`);
      const fields = record.slice(0, tab).split(" ");
      return { type: fields[1], sha: fields[2], path: record.slice(tab + 1) };
    })
    .filter((entry) => entry.type === "blob" || entry.type === "commit");
}

export function readTreeListing({ cwd, ref = "HEAD" } = {}) {
  return parseTreeListing(
    execFileSync("git", ["ls-tree", "-r", "-z", ref], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }),
  );
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
}

/* The pipeline file and the scripts as the checkout holds them: in CI the
 * checkout is the tree, which is what the entries' shas describe. */
function definitionOptions(ciPath) {
  return {
    ciText: readFileSync(ciPath, "utf8"),
    readFile: (path) => readFileSync(path, "utf8"),
  };
}

function main(argv) {
  const command = argv[0];
  const configPath = option(argv, "--config");
  const treePath = option(argv, "--tree");
  const config = readConfig(configPath ?? JOB_INPUTS_PATH);
  const entries = treePath ? parseTreeListing(readFileSync(treePath, "utf8")) : readTreeListing();
  const options = definitionOptions(option(argv, "--ci") ?? ".gitlab-ci.yml");

  if (command === "keys") {
    const keys = computeKeys(config, entries, options);
    // The chunk jobs (#2128; removed when the step-3 plan job decides). An
    // unreadable manifest costs the chunks their reuse, never the other keys.
    let chunks = new Map();
    try {
      chunks = computeChunkKeys(config, readChunkNames(option(argv, "--manifest") ?? CHUNKS_MANIFEST), entries);
    } catch (error) {
      process.stderr.write(`the chunk manifest could not be read (${error.message}): every chunk job runs\n`);
    }
    process.stdout.write(`${formatVariables(new Map([...keys, ...chunks]), (job) => shardNames(config, job))}\n`);
    return 0;
  }
  if (command === "paths") {
    const job = argv[1];
    // The pipeline file is listed once as `.gitlab-ci.yml (own definition)`:
    // the job's key carries its own blocks, not the file's sha.
    const { references } = jobDefinition(options.ciText, job);
    const covered = [
      ...checkoutEntries(config, job, entries),
      ...definitionEntries(config, entries),
    ].map((entry) => entry.path).concat(".gitlab-ci.yml (own definition)", definitionScripts(references, options.readFile));
    process.stdout.write(`${[...new Set(covered)].sort().join("\n")}\n`);
    return 0;
  }
  process.stderr.write("usage: job-inputs.mjs keys|paths <job> [--tree FILE] [--config FILE] [--ci FILE] [--manifest FILE]\n");
  return 2;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exitCode = main(process.argv.slice(2));
}
