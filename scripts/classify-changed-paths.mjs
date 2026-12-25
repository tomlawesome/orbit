import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

export const CI_RISK = Object.freeze({
  FAST: "fast",
  INTEGRATION: "integration",
  SYSTEM: "system",
});

// A lane is a whole-diff verdict, not a per-path one: it applies only when
// *every* changed path belongs to it, and one file outside it puts the change
// back in the ordinary classified pipeline. Where `CI_RISK` says how deep to
// go, a lane says which jobs exist at all -- see the lists in `.gitlab-ci.yml`'s
// `orbit_lane_admits` (#889).
export const CI_LANE = Object.freeze({
  FULL: "full",
  IGNORE_POLICY: "ignore_policy",
  CI: "ci",
  NO_CHANGE: "no_change",
});

const riskRank = new Map([
  [CI_RISK.FAST, 0],
  [CI_RISK.INTEGRATION, 1],
  [CI_RISK.SYSTEM, 2],
]);

const dependencySnapshotPaths = new Set(["pnpm-lock.yaml", "pnpm-workspace.yaml"]);

// The v19 front end and the two things that decide what its visual gate
// builds and compares. Narrower than system risk on purpose: fidelity is the
// only automatic check that layer has (#620), and it should run whenever that
// layer moves without charging every system-risk change for it.
const webPatterns = [/^web\//u, /^pnpm-lock\.yaml$/u, /^pnpm-workspace\.yaml$/u];

// What `smoke`, `smoke_webkit` and `smoke_webkit_mobile`'s
// browser suite answers for (#1181): the front end, as above, plus the suite
// itself and the script that runs it. A merge request that only added a spec
// used to skip the suite, so the new spec first ran after merge. Kept apart
// from `webPatterns` because a spec change cannot move what `fidelity`
// photographs.
// The quarantine list and its check (run by test-frontend.sh) answer for which
// tests the suite leaves out, so a change to either alone runs the suite too.
const browserSuitePatterns = [
  ...webPatterns, /^tests\/e2e\//u, /^scripts\/test-frontend\.sh$/u,
  /^tests\/quarantine\.txt$/u, /^scripts\/check-quarantine\.mjs$/u,
];

// What the `licence_policy` job (#815) reaches for: a change to any of these
// can add or move a dependency, so the installed-tree licence walk needs to
// run. Narrower than a full dependency-snapshot change on purpose -- unlike
// `pathRisk`'s dependencySnapshotPaths, this does not fall back to a
// production-graph comparison, because the licence walk covers the whole
// installed tree regardless of whether production dependencies moved.
const licencePolicyPaths = new Set([
  "pnpm-lock.yaml",
  "package.json",
  "web/package.json",
  "pnpm-workspace.yaml",
  "supply-chain/licence-policy.yml",
]);

// What decides whether an ordinary merge request needs the launcher install
// check at all. It began as the two paths the retired
// `.github/workflows/launcher-install-compat.yml` watched: the installer's own
// contract with orbit-launcher, and the gate's own definition. `.gitlab-ci.yml` is that definition's new home on GitLab (see
// the `launcher_install_compat` job, #819) — it also already falls into the
// default system lane below through the unmatched-path catch-all, so this
// list exists to narrow *this one job's* reach, not to change classifyCiRisk.
//
// Since !895 (ADR-0019) the image also carries the deployment assets an
// install uses, so `install.sh` fetches its helpers out of the digest rather
// than from a source revision. That makes every bundled asset part of what
// this job proves, and a change to one visible to it: the Dockerfile lines
// that copy them, what .dockerignore lets into that build context, and every
// entry of src/lib/deployment-assets.ts's DEPLOYMENT_ASSETS, by its source
// path (deploymentAssetSource: update.sh's is scripts/update.sh). The asset entries
// are spelled out rather than imported because this script runs under plain
// node in CI; classify-changed-paths.test.mjs holds them, and the
// launcher_install_compat changes list in .gitlab-ci.yml, equal to that list.
// ADR-0031 #2/#3: the job also builds and installs the pinned launcher
// itself now, rather than always checking out orbit-launcher's `dev`, so a
// pin bump or a change to how it is built is part of what this job proves
// too.
const launcherCompatPatterns = [
  /^scripts\/install\.sh$/u,
  /^\.gitlab-ci\.yml$/u,
  /^Dockerfile$/u,
  /^\.dockerignore$/u,
  /^docker-compose\.yml$/u,
  /^docker-compose\.mail\.yml$/u,
  /^docker-compose\.kek-rotation\.yml$/u,
  /^docker-compose\.no-document-key\.yml$/u,
  /^docker-compose\.scanner-off\.yml$/u,
  /^\.env-orbit\.example$/u,
  /^config\/tika-config\.json$/u,
  /^scripts\/(?:configure|installer-ui|backup|restore|repair|export-recovery-bundle|import-recovery-bundle|end-maintenance|start-maintenance|update)\.sh$/u,
  /^launcher\/pin\.json$/u,
  /^scripts\/ci\/build-launcher\.sh$/u,
  /^scripts\/ci\/checkout-launcher-source\.sh$/u,
];

// The ignore/policy lane (#889). .gitleaksignore is a list of exact
// commit/file/line fingerprints the secret scan has already been shown. A
// change confined to it can move what `gitleaks`, `licence_policy` and
// `supply_chain_source` conclude and nothing else, so those are the only jobs
// the lane runs. supply-chain/licence-policy.yml is not in it (#1823 D-F2):
// the Dockerfile fails the image build on an apk licence that file does not
// allow, so only a build proves a change to it.
const ignorePolicyLanePaths = new Set([".gitleaksignore"]);

// Paths the image build reads for a verdict of its own, so a change to one
// needs the build and the system jobs even where the path is otherwise fast.
const imageBuildPolicyPaths = new Set(["supply-chain/licence-policy.yml"]);

// The CI-definition lane (#889): the pipeline's own definition, the scripts
// its jobs call, and the classifier that decides which of them run. A change
// confined to these builds no image and stands up no stack, so the lane runs
// `fast` -- where the unit suites that read .gitlab-ci.yml live -- plus
// `gitleaks`, `supply_chain_source`, `code_scanners` (#1592: most of what
// shellcheck and zizmor read is CI) and `knip_scan` (#1596: most of what it
// reads is scripts).
//
// scripts/ci/ is in scope by the owner's decision on #889, and it is the wide
// part of it: several of those scripts are the acceptance stage's own checks
// (verify-privacy-boundary.sh, verify-installed-image.sh and the rest), so a
// change to one is not exercised until the merge into `dev`, where every
// pipeline runs everything again. That is a later red, not an unrun check.
const ciLanePatterns = [
  /^\.gitlab-ci\.yml$/u,
  /^scripts\/ci\//u,
  /^scripts\/classify-changed-paths(?:\.test)?\.mjs$/u,
  // The unit test that pins the lane lists themselves. It runs in `fast`,
  // which this lane runs, so the lane still checks its own definition.
  /^scripts\/gitlab-ci-lanes\.test\.mjs$/u,
];

const fastPatterns = [
  /^docs\//u,
  /^\.github\/ISSUE_TEMPLATE\//u,
  /^\.github\/pull_request_template\.md$/u,
  /^supply-chain\/licence-policy\.yml$/u,
  /^[^/]+\.md$/u,
  /^\.gitignore$/u,
  /^LICENSE$/u,
  /^scripts\/stable-promotion-policy(?:\.test)?\.mjs$/u,
  /^scripts\/[^/]*(?:policy|workflow)\.test\.mjs$/u,
  /^src\/.*\.test\.[cm]?[jt]sx?$/u,
];

const systemPatterns = [
  // The vulnerability policy itself and its evaluator (D1-F2, #1151): a
  // change confined to these can loosen what `supply_chain_image` accepts, so
  // it must force the lane that builds and scans an image, not the cheapest
  // one. (scripts/supply-chain-policy.test.mjs stays fast -- it only exercises
  // the evaluator, it is not what the pipeline runs against the real image.)
  /^\.github\/supply-chain-policy\.json$/u,
  /^scripts\/supply-chain-policy\.mjs$/u,
  /^\.github\/workflows\//u,
  /^Dockerfile$/u,
  // The two deployment compose files stay at the root (installer contract,
  // ADR-0019); the test/CI-only overlays live in compose/ since #442. Both
  // carry system risk, so both are pinned here.
  /^docker-compose(?:\.[^/]+)?\.ya?ml$/u,
  /^compose\//u,
  /^config\//u,
  /^package\.json$/u,
  /^drizzle\//u,
  /^tests\/e2e\//u,
  // The v19 front end IS the shipped application server since the cut (#735):
  // the Dockerfile's web-builder stage builds it and the runner copies it in,
  // and the e2e suite drives it directly. It reached the same lane through the
  // catch-all default below, which was right by accident: this states it
  // (#620).
  /^web\//u,
  /^src\/lib\/(?:auth|env|notifications|runtime-secret)(?:[./-]|$)/u,
  /* `boot` is the startup sequence Next's instrumentation hook used to call
     and SvelteKit's `init` now does (#735): migrate-on-boot and the workers
     both start there, so a change to it carries system risk. */
  /^src\/server\/(?:boot|document|documents|imap|notification|portable|push|readiness|recovery|storage)(?:[./-]|$)/u,
  /^scripts\/(?:backup|build-container|configure|container-entrypoint|deploy-container|export-recovery-bundle|generate-vapid|import-recovery-bundle|install|recovery-crypto|restore|test-backup-restore|test-frontend|test-malware-scanner|test-scanner-container|test-tika-processor|update-and-start|web-deploy|pdf-renderer-runtime-check)\.[^.]+$/u,
];

const integrationPatterns = [
  /^src\/(?:db|lib|server)\//u,
  /^tests\/integration\//u,
  /^scripts\/test-integration\.mjs$/u,
];

function normalizePath(path) {
  return String(path ?? "").replaceAll("\\", "/").trim();
}

// The audit record (#1766): review files under `.agents/reviews/`, at any
// depth. Fast on purpose -- they are prose. A `.` or `..` segment could climb
// out of that directory, so such a path is never an audit record.
function isAuditRecord(path) {
  if (!/^\.agents\/reviews\/.+\.md$/u.test(path)) return false;
  return !path.split("/").some((segment) => segment === "." || segment === "..");
}

function matchesAny(path, patterns) {
  return patterns.some((pattern) => pattern.test(path));
}

/**
 * Returns the cheapest lane that still exercises the boundary affected by a
 * single path. Classification is deliberately allowlisted: unknown paths and
 * dependency snapshots without a proven production-graph comparison run the
 * broad exact-image system lane.
 */
export function pathRisk(path, { productionDependencyGraphChanged } = {}) {
  const normalized = normalizePath(path);
  if (normalized.length === 0) return CI_RISK.SYSTEM;

  if (dependencySnapshotPaths.has(normalized)) {
    return productionDependencyGraphChanged === false ? CI_RISK.FAST : CI_RISK.SYSTEM;
  }
  if (matchesAny(normalized, fastPatterns) || isAuditRecord(normalized)) return CI_RISK.FAST;
  if (matchesAny(normalized, systemPatterns)) return CI_RISK.SYSTEM;
  if (matchesAny(normalized, integrationPatterns)) return CI_RISK.INTEGRATION;
  return CI_RISK.SYSTEM;
}

export function classifyCiRisk(changedPaths, options = {}) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return CI_RISK.SYSTEM;

  let selected = CI_RISK.FAST;
  for (const path of changedPaths) {
    const candidate = pathRisk(path, options);
    if (riskRank.get(candidate) > riskRank.get(selected)) selected = candidate;
  }
  return selected;
}

/**
 * True when a change can move what the v19 fidelity gate photographs. Fails
 * safe: no usable list of changed paths means run it.
 */
export function touchesWeb(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return true;
  return changedPaths.some((path) => matchesAny(normalizePath(path), webPatterns));
}

/**
 * True when a change can move what the browser suite clicks through, or the
 * suite itself. Fails safe the same way `touchesWeb` does.
 */
export function touchesBrowserSuite(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return true;
  return changedPaths.some((path) => matchesAny(normalizePath(path), browserSuitePatterns));
}

/**
 * True when a change can move what the `licence_policy` gate checks. Fails
 * safe the same way `touchesWeb` does: no usable list of changed paths means
 * run it.
 */
export function touchesLicencePolicy(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return true;
  return changedPaths.some((path) => licencePolicyPaths.has(normalizePath(path)));
}

/**
 * True when a change can move whether `launcher_install_compat` has anything
 * new to prove. Fails safe: no usable list of changed paths means run it.
 */
export function touchesLauncherInstallCompat(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return true;
  return changedPaths.some((path) => matchesAny(normalizePath(path), launcherCompatPatterns));
}

/**
 * The narrow lane a whole change falls in, or `full` for everything else
 * (#889). Fails safe the same way the risk classifier does: no usable list of
 * changed paths, or a path that normalises to nothing, means the full
 * pipeline. A lane never relaxes a delivery gate -- `.gitlab-ci.yml`'s
 * `classify` job forces `full` on a push to a delivery branch and on the
 * merge request into `main`, both of which run everything.
 */
export function classifyCiLane(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return CI_LANE.FULL;
  const paths = changedPaths.map((path) => normalizePath(path));
  if (paths.some((path) => path.length === 0)) return CI_LANE.FULL;
  if (paths.every((path) => ignorePolicyLanePaths.has(path))) return CI_LANE.IGNORE_POLICY;
  if (paths.every((path) => matchesAny(path, ciLanePatterns))) return CI_LANE.CI;
  return CI_LANE.FULL;
}

export function ciRequirements(changedPaths, options = {}) {
  const risk = classifyCiRisk(changedPaths, options);
  const dependencySnapshotChanged = Array.isArray(changedPaths)
    && changedPaths.some((path) => dependencySnapshotPaths.has(normalizePath(path)));
  const imageBuildPolicyChanged = Array.isArray(changedPaths)
    && changedPaths.some((path) => imageBuildPolicyPaths.has(normalizePath(path)));
  return {
    risk,
    lane: classifyCiLane(changedPaths),
    build: risk !== CI_RISK.FAST || dependencySnapshotChanged || imageBuildPolicyChanged,
    integration: risk === CI_RISK.INTEGRATION || risk === CI_RISK.SYSTEM,
    system: risk === CI_RISK.SYSTEM || imageBuildPolicyChanged,
    web: touchesWeb(changedPaths),
    e2e: touchesBrowserSuite(changedPaths),
    licence: touchesLicencePolicy(changedPaths),
    launcherCompat: touchesLauncherInstallCompat(changedPaths),
  };
}

/** Compatibility helper retained for existing callers and tests. */
export function isNonExecutablePath(path) {
  return pathRisk(path, { productionDependencyGraphChanged: false }) === CI_RISK.FAST;
}

/** Compatibility helper retained for existing callers and tests. */
export function requiresExecutableValidation(changedPaths) {
  return classifyCiRisk(changedPaths) !== CI_RISK.FAST;
}

// --- what the browser gates cannot reach (#1953, ADR-0050) -------------------
//
// The release check's slow-gates-green may stand on an earlier green run of
// the browser gates (screens_chromium, smoke) when every path that differs
// from that run's tree is one of these. Affected-paths selection with an
// allowlist that fails closed: a path in no class reaches. `pathRisk` is not
// the criterion -- a fast-risk path can still ship in the image the browsers
// open (supply-chain/licence-policy.yml feeds the About screen). Each class is
// checked against the image build and the browser-run code by
// scripts/browser-reach-honesty-1953.test.mjs, which also pins this list.
export const BROWSER_UNREACHABLE_CLASSES = Object.freeze(
  [
    ["docs/**", /^docs\/.+$/u],
    ["*.md (root only)", /^[^/]+\.md$/u],
    [".agents/reviews/**/*.md", /^\.agents\/reviews\/(?:[^/]+\/)*[^/]+\.md$/u],
    [".github/**", /^\.github\/.+$/u],
    [".gitleaksignore", /^\.gitleaksignore$/u],
    [".private-details-allow.toml", /^\.private-details-allow\.toml$/u],
    [".gitignore", /^\.gitignore$/u],
    [".gitattributes", /^\.gitattributes$/u],
    ["LICENSE", /^LICENSE$/u],
    ["renovate.json", /^renovate\.json$/u],
    ["scripts/*.test.mjs", /^scripts\/[^/]+\.test\.mjs$/u],
    ["src/**/*.test.*", /^src\/(?:[^/]+\/)*[^/]*\.test\.[^/]*$/u],
  ].map(([name, pattern]) => Object.freeze({ name, pattern })),
);

/** The profiles the CI stacks start with (pinned against scripts/ci by a test). */
export const CI_COMPOSE_PROFILES = Object.freeze(["processing"]);

/** The compose files the CI stacks lay over docker-compose.yml. */
export const CI_COMPOSE_FILES = Object.freeze([
  "docker-compose.mail.yml",
  "compose/docker-compose.acceptance.yml",
  "compose/docker-compose.ci-cap.yml",
  "compose/docker-compose.local-only.yml",
]);

const EMPTY_CHANGE_LIST = "(empty change list)";

function oddPath(path) {
  if (typeof path !== "string" || path.length === 0 || path.startsWith("/")) return true;
  return path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

/**
 * Splits a change list into the paths the browser gates cannot reach and the
 * rest, each in the order given. `docker-compose.yml` is unreachable only with
 * `compose`, a `composeServiceChange` verdict whose `reaches` is exactly false.
 * Fails closed: no usable list, an odd path, or a path in no class reaches.
 */
export function browserUnreachable(paths, { compose } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) return { unreachable: [], reaching: [EMPTY_CHANGE_LIST] };
  const unreachable = [];
  const reaching = [];
  for (const path of paths) {
    if (oddPath(path)) {
      reaching.push(String(path));
    } else if (path === "docker-compose.yml") {
      const quiet = compose !== null && typeof compose === "object" && compose.reaches === false && Array.isArray(compose.services);
      (quiet ? unreachable : reaching).push(path);
    } else if (BROWSER_UNREACHABLE_CLASSES.some(({ pattern }) => pattern.test(path))) {
      unreachable.push(path);
    } else {
      reaching.push(path);
    }
  }
  return { unreachable, reaching };
}

// --- docker-compose.yml, per service ---------------------------------------------
//
// No YAML library: a small line reader for the file's own shape (top-level keys
// at column 0, services at two spaces), which gives up -- the whole file
// reaches -- on anything it is not sure of. Anchors, aliases and tags are
// judged where a value starts, so `&&` or `*` inside a command is just text.

const COMPOSE_TOP_LEVEL_KEYS = new Set(["name", "services", "networks", "volumes", "configs", "secrets"]);
const PLAIN_KEY = /^((?:[^\s#'"{}[\],&*!|>%@`-]|-(?=\S))[^#]*?)[ ]*:(?=[ ]|$)/u;
const indentOf = (line) => line.length - line.trimStart().length;
const isCommentOrBlank = (line) => line.trim() === "" || line.trimStart().startsWith("#");

/** Why a value starting here is not plain YAML this reader trusts, or null. */
function valueStartDoubt(rest) {
  if (rest.startsWith("&")) return "an anchor";
  if (rest.startsWith("*")) return "an alias";
  if (rest.startsWith("!")) return "a tag";
  if (/^[%@`]/u.test(rest)) return "a reserved indicator";
  if (/^[?:](?:\s|$)/u.test(rest)) return "a complex key";
  return null;
}

/** Checks a flow collection that starts the value; it must close on its line. */
function flowDoubt(value) {
  let depth = 0;
  let quote = null;
  const nextDoubt = (from) => {
    const rest = value.slice(from).trimStart();
    if (rest.startsWith("<<")) return "a merge key";
    return valueStartDoubt(rest);
  };
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote === '"') {
      if (char === "\\") index += 1;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'" && value[index + 1] === "'") index += 1;
      else if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "[" || char === "{" || char === ",") {
      if (char !== ",") depth += 1;
      const doubt = nextDoubt(index + 1);
      if (doubt) return doubt;
    } else if (char === ":" && /\s/u.test(value[index + 1] ?? " ")) {
      const doubt = nextDoubt(index + 1);
      if (doubt) return doubt;
    } else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth < 0) return "an unbalanced flow collection";
      if (depth === 0) {
        const tail = value.slice(index + 1);
        return /^\s*(?:#.*)?$/u.test(tail) ? null : "text after a flow collection";
      }
    } else if (char === "#" && /\s/u.test(value[index - 1] ?? " ")) {
      break;
    }
  }
  return "a flow collection or quoted value that spans lines";
}

/** Checks a quoted value: it must close on its line, followed by nothing but a comment. */
function quotedDoubt(value) {
  const match = value.startsWith('"') ? /^"(?:[^"\\]|\\.)*"/u.exec(value) : /^'(?:[^']|'')*'/u.exec(value);
  if (!match) return "a quoted value that spans lines";
  return /^\s*(?:#.*)?$/u.test(value.slice(match[0].length)) ? null : "text after a quoted value";
}

/**
 * Walks every structural line (block scalar content skipped) and returns the
 * first reason to distrust the text, as "<what> (line N)", or null.
 */
function composeTextDoubt(lines) {
  let blockIndent = null;
  for (let number = 0; number < lines.length; number += 1) {
    const line = lines[number];
    if (blockIndent !== null) {
      if (line.trim() === "" || indentOf(line) > blockIndent) continue;
      blockIndent = null;
    }
    if (isCommentOrBlank(line)) continue;
    const at = ` (line ${number + 1})`;
    let rest = line.trimStart();
    // The column a block text's lines must be indented past: the key's when
    // the header follows a key (`- K: |`), else the innermost dash's (`- |`).
    let column = indentOf(line);
    for (;;) {
      const doubt = valueStartDoubt(rest);
      if (doubt) return `${doubt}${at}`;
      if (rest === "-" || rest.startsWith("- ")) {
        column = line.length - rest.length;
        rest = rest.slice(1).trimStart();
        continue;
      }
      break;
    }
    const key = PLAIN_KEY.exec(rest);
    if (key) {
      column = line.length - rest.length;
      const name = key[1].trim();
      if (name === "<<") return `a merge key${at}`;
      if (name === "extends" || name === "include") return `an ${name}: key${at}`;
      rest = rest.slice(key[0].length).trimStart();
      const doubt = valueStartDoubt(rest);
      if (doubt) return `${doubt}${at}`;
    } else if (rest.startsWith("<<")) {
      return `a merge key${at}`;
    }
    if (rest.startsWith("[") || rest.startsWith("{")) {
      const doubt = flowDoubt(rest);
      if (doubt) return `${doubt}${at}`;
    } else if (rest.startsWith('"') || rest.startsWith("'")) {
      const doubt = quotedDoubt(rest);
      if (doubt) return `${doubt}${at}`;
    } else if (/^[|>][0-9+-]*\s*(?:#.*)?$/u.test(rest)) {
      blockIndent = column;
    } else if (/^[|>]/u.test(rest)) {
      return `a block scalar header this reader does not know${at}`;
    }
  }
  return null;
}

/**
 * Splits a compose text into its service blocks and the text outside them, or
 * says why it cannot. Comment and blank lines after a service belong to it.
 */
function parseCompose(text) {
  if (text.includes("\t")) return { doubt: "a tab character" };
  if (text.includes("\r")) return { doubt: "a carriage return" };
  const lines = text.split("\n");
  const doubt = composeTextDoubt(lines);
  if (doubt) return { doubt };
  const outside = [];
  const services = new Map();
  const seen = new Set();
  let section = null;
  let service = null;
  for (let number = 0; number < lines.length; number += 1) {
    const line = lines[number];
    const at = ` (line ${number + 1})`;
    if (!isCommentOrBlank(line) && indentOf(line) === 0) {
      const top = /^([A-Za-z_][\w.-]*):(?:[ ]+(.*))?$/u.exec(line);
      if (!top) return { doubt: `a top-level line that is not a key${at}` };
      if (!COMPOSE_TOP_LEVEL_KEYS.has(top[1])) return { doubt: `the top-level key ${top[1]}${at}` };
      if (seen.has(top[1])) return { doubt: `the top-level key ${top[1]} twice${at}` };
      seen.add(top[1]);
      section = top[1];
      service = null;
      if (section === "services" && (top[2] ?? "").replace(/#.*$/u, "").trim() !== "") {
        return { doubt: `a services: key with a value on its line${at}` };
      }
      outside.push(line);
      continue;
    }
    if (section === null) {
      if (!isCommentOrBlank(line)) return { doubt: `an indented line before any top-level key${at}` };
      outside.push(line);
      continue;
    }
    if (section !== "services") {
      outside.push(line);
      continue;
    }
    if (isCommentOrBlank(line)) {
      (service ? service.lines : outside).push(line);
      continue;
    }
    const indent = indentOf(line);
    if (indent === 2) {
      const key = /^ {2}([A-Za-z0-9][\w.-]*):[ ]*(?:#.*)?$/u.exec(line);
      if (!key) return { doubt: `a line at the service level that is not a service name${at}` };
      if (services.has(key[1])) return { doubt: `the service ${key[1]} twice${at}` };
      service = { lines: [line] };
      services.set(key[1], service);
    } else if (indent >= 4 && service) {
      service.lines.push(line);
    } else {
      return { doubt: `a line indented ${indent} in the services: block${at}` };
    }
  }
  if (!seen.has("services")) return { doubt: "no services: block" };
  return {
    outside: outside.join("\n"),
    services: new Map([...services].map(([name, block]) => [name, block.lines])),
  };
}

/** A service's profiles: null when it has none, or { doubt }. */
function serviceProfiles(lines) {
  const at = lines.flatMap((line, index) => (/^ {4}profiles:/u.test(line) ? [index] : []));
  if (at.length === 0) return { profiles: null };
  if (at.length > 1) return { doubt: "profiles: twice" };
  const entry = (raw) => {
    const match = /^(["']?)([A-Za-z0-9_.-]+)\1$/u.exec(raw.trim());
    return match ? match[2] : null;
  };
  const inline = lines[at[0]].slice("    profiles:".length).replace(/\s#.*$/u, "").trim();
  let profiles = [];
  if (inline !== "") {
    const list = /^\[(.*)\]$/u.exec(inline);
    if (!list) return { doubt: "a profiles: form other than a list" };
    if (list[1].trim() !== "") profiles = list[1].split(",").map(entry);
  } else {
    for (const line of lines.slice(at[0] + 1)) {
      if (isCommentOrBlank(line)) continue;
      if (indentOf(line) <= 4) break;
      const item = /^ {5,}- +(.*?)\s*(?:#.*)?$/u.exec(line);
      if (!item) return { doubt: "a profiles: form other than a list" };
      profiles.push(entry(item[1]));
    }
    if (profiles.length === 0) return { doubt: "a profiles: key with no list" };
  }
  if (profiles.some((profile) => profile === null)) return { doubt: "a profile name this reader does not know" };
  return { profiles };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const namesService = (text, name) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(name)}(?![A-Za-z0-9_-])`, "u").test(text);

/**
 * Which services of docker-compose.yml a change touches, and whether any of
 * them can reach the CI stacks: `{ reaches: false, services }` (sorted) when
 * every changed service is one no CI stack starts, else `{ reaches: true,
 * reason }`. A changed service is quiet only when, in each version it exists
 * in, it carries a profiles: list with no CI profile; no other service in
 * either version names it; and no text in `otherComposeTexts` (the
 * CI_COMPOSE_FILES at both trees) names it. Any text outside the service
 * blocks that changed reaches; any doubt about the shape reaches, with a
 * reason starting "whole file:".
 */
export function composeServiceChange(oldText, newText, { otherComposeTexts = [] } = {}) {
  if (typeof oldText !== "string" || typeof newText !== "string") {
    return { reaches: true, reason: "whole file: it exists at only one of the two trees" };
  }
  if (!Array.isArray(otherComposeTexts) || otherComposeTexts.some((text) => text != null && typeof text !== "string")) {
    return { reaches: true, reason: "whole file: the CI compose files could not be read" };
  }
  if (oldText === newText) return { reaches: false, services: [] };
  const before = parseCompose(oldText);
  if (before.doubt) return { reaches: true, reason: `whole file: ${before.doubt} in the old version` };
  const after = parseCompose(newText);
  if (after.doubt) return { reaches: true, reason: `whole file: ${after.doubt}` };
  if (before.outside !== after.outside) return { reaches: true, reason: "a change outside the service blocks" };

  const blockText = (versions, name) => versions.services.get(name)?.join("\n");
  const names = [...new Set([...before.services.keys(), ...after.services.keys()])];
  const changed = names.filter((name) => blockText(before, name) !== blockText(after, name)).sort();
  const overlays = otherComposeTexts.filter((text) => typeof text === "string");
  const ciProfiles = new Set(CI_COMPOSE_PROFILES);
  for (const name of changed) {
    for (const version of [before, after]) {
      const lines = version.services.get(name);
      if (!lines) continue;
      const found = serviceProfiles(lines);
      if (found.doubt) return { reaches: true, reason: `whole file: ${found.doubt} in service ${name}` };
      if (!found.profiles || found.profiles.length === 0) {
        return { reaches: true, reason: `service ${name} has no profiles, so every stack starts it` };
      }
      const inCi = found.profiles.filter((profile) => ciProfiles.has(profile));
      if (inCi.length > 0) return { reaches: true, reason: `service ${name} is started by CI (profile ${inCi.join(", ")})` };
    }
    for (const version of [before, after]) {
      for (const [other, lines] of version.services) {
        if (other === name) continue;
        const code = lines.filter((line) => !isCommentOrBlank(line)).join("\n");
        if (namesService(code, name)) return { reaches: true, reason: `service ${name} is named by service ${other}` };
      }
    }
    if (overlays.some((text) => namesService(text, name))) {
      return { reaches: true, reason: `service ${name} is named by a compose file CI uses` };
    }
  }
  return { reaches: false, services: changed };
}

function changedFilesFromGit(base, head) {
  return execFileSync("git", ["diff", "--name-only", `${base}...${head}`], {
    cwd: repositoryRoot,
    encoding: "utf8",
  })
    .split(/\r?\n/u)
    .map((path) => path.trim())
    .filter(Boolean);
}

function assertCommitSha(value, name) {
  if (!/^[0-9a-f]{40}$/u.test(value ?? "")) {
    throw new Error(`${name} is not an exact commit SHA`);
  }
}

function writeSnapshotFile(ref, path, targetRoot) {
  const content = execFileSync("git", ["show", `${ref}:${path}`], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  const target = join(targetRoot, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
}

function productionGraphAt(ref) {
  const snapshotRoot = mkdtempSync(join(tmpdir(), "orbit-production-graph-"));
  try {
    for (const path of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
      writeSnapshotFile(ref, path, snapshotRoot);
    }
    const output = execFileSync(
      "pnpm",
      ["list", "--prod", "--depth", "Infinity", "--json", "--lockfile-only", "--dir", snapshotRoot],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: { ...process.env, CI: "true", NO_COLOR: "1" },
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const graph = JSON.parse(output);
    const identities = new Set();

    function collect(value) {
      if (Array.isArray(value)) {
        for (const entry of value) collect(entry);
        return;
      }
      if (!value || typeof value !== "object") return;
      if (typeof value.from === "string" && typeof value.version === "string") {
        identities.add(`${value.from}@${value.version}|${value.resolved ?? ""}`);
      }
      for (const child of Object.values(value)) collect(child);
    }

    collect(graph);
    return [...identities].sort();
  } finally {
    rmSync(snapshotRoot, { recursive: true, force: true });
  }
}

export function productionDependencyGraphChanged(base, head) {
  assertCommitSha(base, "ORBIT_BASE_SHA");
  assertCommitSha(head, "ORBIT_HEAD_SHA");
  const baseGraph = productionGraphAt(base);
  const headGraph = productionGraphAt(head);
  return JSON.stringify(baseGraph) !== JSON.stringify(headGraph);
}

function main() {
  const base = process.env.ORBIT_BASE_SHA;
  const head = process.env.ORBIT_HEAD_SHA;

  let risk = CI_RISK.SYSTEM;
  let reason = "no pull-request comparison available";
  let changedPaths = [];
  let graphChanged;
  let comparisonProven = false;

  if (base && head) {
    try {
      assertCommitSha(base, "ORBIT_BASE_SHA");
      assertCommitSha(head, "ORBIT_HEAD_SHA");
      changedPaths = changedFilesFromGit(base, head);
      if (changedPaths.some((path) => dependencySnapshotPaths.has(normalizePath(path)))) {
        graphChanged = productionDependencyGraphChanged(base, head);
      }
      risk = classifyCiRisk(changedPaths, { productionDependencyGraphChanged: graphChanged });
      reason = `${changedPaths.length} changed path(s)`;
      comparisonProven = true;
      for (const path of changedPaths) {
        console.log(`${pathRisk(path, { productionDependencyGraphChanged: graphChanged }).padEnd(11)} ${path}`);
      }
    } catch (error) {
      risk = CI_RISK.SYSTEM;
      reason = "the change comparison or dependency graph could not be proven";
      console.error(`CI risk classification fell back to system validation: ${String(error?.message ?? error)}`);
    }
  }

  const requirements = ciRequirements(changedPaths, {
    productionDependencyGraphChanged: graphChanged,
  });
  // A comparison failure above leaves risk at system even if changedPaths is
  // empty, so preserve that fail-safe result instead of recomputing it.
  // A comparison that worked and found nothing is not the same as one that
  // failed (#1597): the merge request changes no file, a back-merge for
  // instance, so there is nothing to test that its target has not already
  // passed. The pure helpers above still treat an empty list as unknown,
  // because without this proof it is.
  const unchanged = comparisonProven && changedPaths.length === 0;
  if (unchanged) {
    risk = CI_RISK.FAST;
    reason = "the comparison found no changed path";
  }
  const build = !unchanged && (risk === CI_RISK.SYSTEM || requirements.build);
  const integration = !unchanged && (risk === CI_RISK.SYSTEM || requirements.integration);
  const system = !unchanged && (risk === CI_RISK.SYSTEM || requirements.system);
  const web = !unchanged && requirements.web;
  const e2e = !unchanged && requirements.e2e;
  const licence = !unchanged && requirements.licence;
  const launcherCompat = !unchanged && requirements.launcherCompat;
  // A lane is a claim about the whole diff, so a diff that could not be proven
  // has no lane at all -- the same fail-safe the three axes above apply.
  const lane = unchanged ? CI_LANE.NO_CHANGE : comparisonProven ? requirements.lane : CI_LANE.FULL;
  console.log(
    `CI risk classification: risk=${risk} lane=${lane} build=${build} integration=${integration} system=${system} web=${web} e2e=${e2e} licence=${licence} launcher_compat=${launcherCompat} (${reason}).`,
  );
  if (graphChanged !== undefined) {
    console.log(`Production dependency graph changed: ${graphChanged}.`);
  }

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `risk=${risk}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `lane=${lane}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `build=${build}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `integration=${integration}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `system=${system}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `web=${web}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `e2e=${e2e}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `licence=${licence}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `launcher_compat=${launcherCompat}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
