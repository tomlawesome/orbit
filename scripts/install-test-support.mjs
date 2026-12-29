// Shared fixtures for the install.sh suites (scripts/install.*.test.mjs): the
// fake `docker`, the fake engine, the settings and the helpers they all use.
// Not a test file, so Vitest does not collect it; each test file imports it
// once per worker. The suite was one file, scripts/install.test.mjs, split so
// its parts run in parallel (#1377).

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync as makeTempDir,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { testCliBundle } from "./test-cli-bundle.mjs";
import { ptyWatchdog } from "./pty-deadline.mjs";
import { installTimeoutShim } from "./test-support/timeout-shim.mjs";
import { failOnProcessDeadline, processGuard, processWatchdog } from "./process-budget.mjs";
import { DEPLOYMENT_ASSETS, deploymentAssetSource } from "../src/lib/deployment-assets.ts";

// scripts/install.sh, the bootstrap shell around the install engine (#1212).
//
// Since the flip this script owns three things and this suite proves them:
// the bootstrap before the engine (arguments, settings, tools, the release
// manifest and its signatures, the pull, the image's labels and banner, the
// Docker facts the engine needs), the one engine run and what the shell does
// with its outcome, and Compose after the commit (service images, start,
// readiness, the completion screen). Everything the engine decides --
// target validation, volume safety, configuration, OIDC discovery, the file
// transaction, the launcher tree -- is proven in src/lib/*.test.ts and
// src/cli/orbit.install.test.ts. Every case the bash-era suite held is
// mapped to the test that now proves it in
// docs/adr-notes/1212-bash-test-retirement.md.
//
// Fully mocked: a fake `docker` first on PATH answers the bootstrap's calls
// from FAKE_* settings and runs the real engine from this checkout (the bundle the
// Vitest globalSetup builds once per run) for the one `docker run ... /opt/orbit/cli/orbit.js install`, with
// the bind mounts translated back to host paths -- so the shell and the
// engine are exercised together without a daemon, an image or a network.

export const installScript = fileURLToPath(new URL("./install.sh", import.meta.url));
export const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const engineCli = testCliBundle();
const engineStdio = fileURLToPath(new URL("./test-engine-container-stdio.cjs", import.meta.url));
// #2039: the one poll a shell fake waits with (wait_for_path).
const TEST_WAIT_SH = fileURLToPath(new URL("./test-wait.sh", import.meta.url));

export const repository = "example/orbit-fixture";
export const registry = "fake-registry.example";
export const imageRepository = `${registry}/${repository}`;
export const digest = "a".repeat(64);
// Every folder this module makes is removed when the process exits (group 6
// L-S1); before, each run left more orbit-install-* folders behind.
const madeFolders = [];
process.on("exit", () => {
  for (const folder of madeFolders) rmSync(folder, { recursive: true, force: true });
});
function mkdtempSync(prefix) {
  const folder = makeTempDir(prefix);
  madeFolders.push(folder);
  return folder;
}

export const revision = "b".repeat(40);
export const resolvedReference = `${imageRepository}@sha256:${digest}`;
export const preflightSuccessLine =
  "Orbit installer: configuration, OIDC discovery, and Docker Compose preflight passed; starting services.";
// The real list, not a copy (#1536 T-Q6): an asset added to DEPLOYMENT_ASSETS is
// then in the fake image's bundle, and so checked by every install test.
export const deploymentAssets = DEPLOYMENT_ASSETS;

// A release manifest handed over already verified, as get-orbit.sh or the
// launcher would (ADR-0031 #7).
export const releaseManifestDir = mkdtempSync(join(tmpdir(), "orbit-install-manifest-fixture-"));
export const releaseManifestPath = join(releaseManifestDir, "orbit-release-manifest.json");
writeFileSync(
  releaseManifestPath,
  JSON.stringify(
    {
      schema: "https://tomlawson.io/schemas/orbit-release-manifest/v1",
      version: "v1.2.0",
      channel: "preview",
      commit: revision,
      image: { repository: imageRepository, digest: `sha256:${digest}` },
      launcher: { tag: "v1.0.0", commit: revision },
      files: {},
      recordedAt: "2026-09-24T00:00:00Z",
    },
    null,
    2,
  ),
);

// The image's bundled deployment assets (ADR-0019): this checkout's own.
export const assetsRoot = mkdtempSync(join(tmpdir(), "orbit-install-assets-"));
for (const asset of deploymentAssets) {
  mkdirSync(dirname(join(assetsRoot, asset)), { recursive: true });
  copyFileSync(join(repositoryRoot, deploymentAssetSource(asset)), join(assetsRoot, asset));
}

// #1985: what the update's records and files copy look like right now, read
// from the folder the process runs in. Shared by the fake docker and the fake
// backup.sh (plain JavaScript, no backticks or template syntax: it is pasted
// into both). FAKE_RECORD_TRACE=1 makes the fake docker append this to
// record-trace.jsonl on every call, so a test reads the states in order.
const recordSnapshotSource = `
function recordSnapshot() {
  const root = "orbit-install-backups";
  const found = {};
  let stamps = [];
  try { stamps = fs.readdirSync(root); } catch { return found; }
  for (const stamp of stamps) {
    const dir = root + "/" + stamp;
    let names = [];
    try { names = fs.readdirSync(dir).sort(); } catch { continue; }
    const entry = { names, files: null, filesEnv: null };
    for (const name of names) {
      if (!name.startsWith("update-record")) continue;
      try {
        entry[name] = { content: fs.readFileSync(dir + "/" + name, "utf8"), mode: (fs.lstatSync(dir + "/" + name).mode & 0o777).toString(8) };
      } catch {}
    }
    if (names.includes("files")) {
      try { entry.files = fs.readdirSync(dir + "/files").sort(); } catch {}
      try { entry.filesEnv = fs.readFileSync(dir + "/files/.env-orbit", "utf8"); } catch {}
    }
    found[stamp] = entry;
  }
  return found;
}
`;

// The fake docker. Every call is appended to FAKE_CALL_LOG as
// "docker <args>"; the engine run's own argv and environment go to
// FAKE_ENGINE_LOG as JSON.
export const fakeDockerScript = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const argv = process.argv.slice(2);
// A pasted-command wrapper passes "--" first: Node would otherwise act on a docker-style --env-file argument itself.
if (argv[0] === "--") argv.shift();
const env = process.env;
if (env.FAKE_CALL_LOG) fs.appendFileSync(env.FAKE_CALL_LOG, "docker " + argv.join(" ") + "\\n");
${recordSnapshotSource}
// #1985 (opt-in): the update record and files copy as they stood at this call.
if (env.FAKE_RECORD_TRACE === "1" && env.FAKE_STATE_DIR) {
  fs.appendFileSync(env.FAKE_STATE_DIR + "/record-trace.jsonl", JSON.stringify({ call: "docker " + argv.join(" "), records: recordSnapshot() }) + "\\n");
}
const out = (text) => process.stdout.write(text);
const json = (name, fallback) => (env[name] ? JSON.parse(env[name]) : fallback);
const flagValue = (flag) => {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
};
const volumes = (env.FAKE_VOLUMES ?? "").split("\\n").filter(Boolean);
const exit = (code) => process.exit(code);
// #1987: image identity and the build the stack's containers were made from.
// FAKE_IMAGE_IDS maps a reference to the ID docker image inspect --format '{{.Id}}'
// answers ("unreadable": the read fails); any other reference has "sha256:" + the
// SHA-256 of its text. FAKE_IMAGE_GONE_AFTER_UP lists references (comma-separated)
// that no docker image inspect finds once compose up has been called.
const stateFile = (name) => (env.FAKE_STATE_DIR ?? "/nonexistent") + "/" + name;
function imageIdOf(reference) {
  const ids = json("FAKE_IMAGE_IDS", {});
  if (ids[reference] !== undefined) return ids[reference];
  return "sha256:" + require("node:crypto").createHash("sha256").update(reference).digest("hex");
}
// The image a compose call would create orbit-app from: ORBIT_IMAGE from the environment, else the env file's.
function composeImage() {
  if (env.ORBIT_IMAGE) return env.ORBIT_IMAGE;
  try {
    const match = /^ORBIT_IMAGE=(.+)$/m.exec(fs.readFileSync(flagValue("--env-file") ?? ".env-orbit", "utf8"));
    if (match) return match[1];
  } catch {}
  return "";
}
// The image the containers were last created from (written by every compose up), else what a compose call would use now.
function stackImage() {
  try {
    return fs.readFileSync(stateFile("stack-image"), "utf8");
  } catch {}
  return composeImage();
}
// A knob keyed by the stack's image: the entry for that reference, else "*", else undefined.
function forStackImage(name) {
  const map = json(name, {});
  const image = stackImage();
  return map[image] !== undefined ? map[image] : map["*"];
}
// The suffix of a marker for the timeout shim (#2039 chunk 5): ".<call>" under a shim call, else none.
const shimCall = env.ORBIT_TIMEOUT_SHIM_CALL ? "." + env.ORBIT_TIMEOUT_SHIM_CALL : "";
// Blocks until a signal kills this process (120s at most), after telling the test where it is. A test on the
// timeout shim (ORBIT_TIMEOUT_SHIM_DIR set) gets hung-<name>[.<call>] there too, and no 120s: the shim ends it.
function hang(name) {
  if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/hung-" + name, String(process.pid));
  if (env.ORBIT_TIMEOUT_SHIM_DIR) {
    fs.writeFileSync(env.ORBIT_TIMEOUT_SHIM_DIR + "/hung-" + name + shimCall, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
}

function runEngine() {
  const engineEnv = { PATH: env.PATH, HOME: env.HOME, TERM: env.TERM, ORBIT_ENGINE_CONTEXT: "container", ORBIT_INSTALL_TEST_ASSETS_ROOT: env.FAKE_ASSETS_ROOT, ...(env.ORBIT_INSTALL_TEST_STOP_IN_COPY ? { ORBIT_INSTALL_TEST_STOP_IN_COPY: env.ORBIT_INSTALL_TEST_STOP_IN_COPY } : {}), ...(env.ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN ? { ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN: env.ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN } : {}) };
  const mounts = [];
  const valueFlags = new Set(["-e", "--env", "-v", "--volume", "--entrypoint", "--network", "--user", "--name"]);
  let index = 1;
  let entrypoint;
  for (; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith("-")) break;
    if (!valueFlags.has(flag)) continue;
    const value = argv[++index];
    if (flag === "-e" || flag === "--env") {
      const eq = value.indexOf("=");
      if (eq >= 0) engineEnv[value.slice(0, eq)] = value.slice(eq + 1);
      else if (env[value] !== undefined) engineEnv[value] = env[value];
    } else if (flag === "-v" || flag === "--volume") {
      const [source, target] = value.split(":");
      mounts.push([target, source]);
    } else if (flag === "--entrypoint") {
      entrypoint = value;
    }
  }
  const image = argv[index];
  let rest = argv.slice(index + 1);
  // #1985: install.sh reads a bundled deployment asset out of the image (a folder that lacks scripts/backup.sh gets this release's copy).
  // Served from FAKE_ASSETS_ROOT as plain bytes; not an engine run, so it is not in the engine log.
  if (["cat", "/bin/cat", "/usr/bin/cat"].includes(entrypoint ?? "") && (rest[0] ?? "").startsWith("/opt/orbit/deploy/")) {
    const file = env.FAKE_ASSETS_ROOT + rest[0].slice("/opt/orbit/deploy".length);
    if (!fs.existsSync(file)) {
      process.stderr.write("cat: " + rest[0] + ": No such file or directory\\n");
      exit(1);
    }
    process.stdout.write(fs.readFileSync(file));
    exit(0);
  }
  const translate = (value) => {
    for (const [target, source] of mounts) {
      if (value === target) return source;
      if (value.startsWith(target + "/")) return source + value.slice(target.length);
    }
    return value;
  };
  for (const key of Object.keys(engineEnv)) engineEnv[key] = translate(engineEnv[key]);
  Object.assign(engineEnv, json("FAKE_ENGINE_EXTRA_ENV", {}));
  if (env.FAKE_ENGINE_LOG) fs.appendFileSync(env.FAKE_ENGINE_LOG, JSON.stringify({ argv, entrypoint, image, rest, env: engineEnv }) + "\\n");
  // #1985 (opt-in) FAKE_ENGINE_MARKS=1: a line on stdout at the start of each engine run, so a test can order install.sh's own stdout lines against the runs.
  const stageOf = (args) => (args.includes("--choose") ? "choose" : args.includes("--plan") ? "plan" : args.includes("--planned") ? "apply" : "full");
  if (env.FAKE_ENGINE_MARKS === "1") process.stdout.write("fake-engine-run: " + stageOf(rest) + "\\n");
  // #1985 decision 1: what the engine does with a first run given --action auto --plan: the menu or auto-detect chooses.
  // An update ends the run as a plan (nothing written, so no write-run knob applies; the knobs apply to the --planned run
  // after); an install carries on in the same run. FAKE_AUTO_PLAN_RESOLVES=update|install says which; unset, a canned
  // outcome (FAKE_ENGINE_EXIT) decides: fresh=0 is an update, anything else is the run that writes, as before.
  // FAKE_AUTO_PLAN_NO_PLAN=1 is a misbehaving engine: it goes on to a canned update outcome in that run, without plan=1.
  const cannedUpdate = env.FAKE_ENGINE_EXIT !== undefined && /^fresh=0$/m.test(env.FAKE_ENGINE_OUTCOME ?? "");
  const autoPlanResolves = env.FAKE_AUTO_PLAN_NO_PLAN === "1" ? undefined : (env.FAKE_AUTO_PLAN_RESOLVES ?? (cannedUpdate ? "update" : undefined));
  if (autoPlanResolves && rest.includes("--plan") && rest[rest.indexOf("--action") + 1] === "auto") {
    rest = rest.filter((arg) => !(autoPlanResolves === "install" && arg === "--plan")).map((arg, at, all) => (all[at - 1] === "--action" ? autoPlanResolves : arg));
  }
  if (entrypoint !== "node" || rest[0] !== "/opt/orbit/cli/orbit.js") {
    process.stderr.write("fake docker: unexpected run\\n");
    exit(125);
  }
  // #2001: the menu's first run is a choosing run (--choose, only with --action auto). FAKE_AUTO_PLAN_RESOLVES / a canned update
  // say what it chose. An install carries on in the same run, as the full run it always was (the flag is dropped). An update
  // ends the run at the choice: the outcome is FAKE_CHOOSE_OUTCOME, else a plain "update chosen"; FAKE_CHOOSE_EXIT is its exit
  // status (0). Unresolved, the run goes to the real engine, which has the flag itself. The plan run after it is always the real engine.
  if (rest.includes("--choose")) {
    const chosen = env.FAKE_AUTO_PLAN_RESOLVES ?? (cannedUpdate || env.FAKE_CHOOSE_OUTCOME !== undefined ? "update" : undefined);
    if (chosen === "install") {
      rest = rest.filter((arg) => arg !== "--choose").map((arg, at, all) => (all[at - 1] === "--action" ? "install" : arg));
    } else if (chosen === "update") {
      const outcomeAt = rest.indexOf("--outcome");
      if (outcomeAt >= 0) fs.writeFileSync(translate(rest[outcomeAt + 1]), env.FAKE_CHOOSE_OUTCOME ?? "status=ok\\nchoice=1\\naction=update\\nrecreate=0\\n", { mode: 0o600 });
      exit(Number(env.FAKE_CHOOSE_EXIT ?? 0));
    }
  }
  const targetRoot = () => translate(rest[rest.indexOf("--dir") + 1]);
  // #1984: an update runs the engine twice, a plan run (--plan) that writes nothing, then the apply run.
  // The canned and hard-stop knobs below stand in for the run that writes, so the plan run is always the real engine.
  // #1985 decision 1: a run still given --action auto --plan here was not resolved to an update above: it is the one run
  // of an install the menu chose (or a canned engine that is not an update), the run that writes, so the knobs apply.
  const planRun = rest.includes("--plan") && rest[rest.indexOf("--action") + 1] !== "auto";
  const writing = planRun ? {} : env;
  // #2028 review: FAKE_ENGINE_KILL_STAGE=<stage> hands the apply run the engine's own SIGKILL point
  // (ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE: transaction-begun, before the commit; transaction-committed, after it), so
  // the engine dies there and leaves its staging folder; the fake docker then holds (hung-engine-killed) until the test
  // kills the run: a power cut inside the apply run, before its clean-up.
  if (writing.FAKE_ENGINE_KILL_STAGE) engineEnv.ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE = writing.FAKE_ENGINE_KILL_STAGE;
  // A file the person saved in the folder while the engine was still running (redesign r2): written once, just before the engine hangs or exits.
  let personWrote = false;
  const personWrites = () => {
    if (personWrote || !writing.FAKE_ENGINE_PERSON_WRITES) return;
    personWrote = true;
    const { path, content, mode } = JSON.parse(env.FAKE_ENGINE_PERSON_WRITES);
    const written = path.startsWith("/") ? path : targetRoot() + "/" + path;
    fs.writeFileSync(written, content);
    // The person's own mode, whatever umask the installer runs the engine under (redesign r5 B10).
    if (mode !== undefined) fs.chmodSync(written, mode);
  };
  // An engine still running before it commits anything (O-R4).
  if (writing.FAKE_ENGINE_HANG_BEFORE === "1") {
    personWrites();
    hang("engine");
  }
  if (writing.FAKE_ENGINE_EXIT !== undefined) {
    // A canned engine: leave the files asked for in the target, write the outcome asked for, if any, and exit.
    // FAKE_ENGINE_DROP_ENV_KEY=APP_URL: the run that writes removes that key's lines from .env-orbit (the plan run, which writes nothing, never does).
    if (writing.FAKE_ENGINE_DROP_ENV_KEY !== undefined) {
      const environmentFile = targetRoot() + "/.env-orbit";
      const kept = fs.readFileSync(environmentFile, "utf8").split("\\n").filter((line) => !line.startsWith(writing.FAKE_ENGINE_DROP_ENV_KEY + "="));
      fs.writeFileSync(environmentFile, kept.join("\\n"));
    }
    // Redesign r2: first, the journal of the names it may write, beside the outcome; unset, no journal (an engine that died first, or an older image).
    const journalAt = rest.indexOf("--outcome");
    if (env.FAKE_ENGINE_WRITTEN !== undefined && journalAt >= 0) {
      const outcomePath = translate(rest[journalAt + 1]);
      const names = env.FAKE_ENGINE_WRITTEN.endsWith("\\n") ? env.FAKE_ENGINE_WRITTEN : env.FAKE_ENGINE_WRITTEN + "\\n";
      fs.writeFileSync(outcomePath.slice(0, outcomePath.lastIndexOf("/")) + "/written", names, { mode: 0o600 });
    }
    if (env.FAKE_ENGINE_LEAVES) {
      // {"relative/path": content | null | {content | base64 | symlink, mode}}; a trailing "/" is a directory (redesign r1).
      const root = translate(rest[rest.indexOf("--dir") + 1]);
      const directoryModes = [];
      // "@<file>" reads the JSON from a file: a whole committed tree is too large for one environment string.
      const leaves = env.FAKE_ENGINE_LEAVES.startsWith("@") ? fs.readFileSync(env.FAKE_ENGINE_LEAVES.slice(1), "utf8") : env.FAKE_ENGINE_LEAVES;
      for (const [relative, value] of Object.entries(JSON.parse(leaves))) {
        const path = root + "/" + relative.replace(/\\/+$/, "");
        const spec = value !== null && typeof value === "object" ? value : { content: value };
        if (relative.endsWith("/")) {
          fs.mkdirSync(path, { recursive: true });
          if (spec.mode !== undefined) directoryModes.unshift([path, spec.mode]);
          continue;
        }
        fs.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
        if (spec.symlink !== undefined) {
          fs.symlinkSync(spec.symlink, path);
          continue;
        }
        fs.writeFileSync(path, spec.base64 !== undefined ? Buffer.from(spec.base64, "base64") : (spec.content ?? ""));
        if (spec.mode !== undefined) fs.chmodSync(path, spec.mode);
      }
      // Directory modes last, deepest first, so a read-only directory still received its files.
      for (const [path, mode] of directoryModes) fs.chmodSync(path, mode);
    }
    // #1987 (decision J): FAKE_ENGINE_FILES_COPY, {"<name>": content}, writes the previous release's files copy
    // (<ORBIT_INSTALL_UPDATE_FILES_DIR>/<name>) that a real engine makes before it commits.
    if (env.FAKE_ENGINE_FILES_COPY && engineEnv.ORBIT_INSTALL_UPDATE_FILES_DIR) {
      const copyRoot = targetRoot() + "/" + engineEnv.ORBIT_INSTALL_UPDATE_FILES_DIR;
      fs.mkdirSync(copyRoot, { recursive: true });
      for (const [name, content] of Object.entries(JSON.parse(env.FAKE_ENGINE_FILES_COPY))) fs.writeFileSync(copyRoot + "/" + name, content);
    }
    const outcomeIndex = rest.indexOf("--outcome");
    if (env.FAKE_ENGINE_OUTCOME !== undefined && outcomeIndex >= 0) {
      fs.writeFileSync(translate(rest[outcomeIndex + 1]), env.FAKE_ENGINE_OUTCOME, { mode: 0o600 });
      // A work directory whose model-pull.out cannot be written (stands in for a full disk).
      if (env.FAKE_LOCK_ORIGINALS === "1") {
        // The copy of the originals cannot be removed afterwards (a read-only folder inside the install folder's backups).
        const root = process.cwd() + "/orbit-install-backups";
        if (fs.existsSync(root)) for (const stamp of fs.readdirSync(root)) if (fs.existsSync(root + "/" + stamp + "/originals")) fs.chmodSync(root + "/" + stamp + "/originals", 0o500);
      }
      if (env.FAKE_PLANT_PULL_OUT_DIR === "1") fs.mkdirSync(translate(rest[outcomeIndex + 1]).replace(/[^/]*$/, "") + "model-pull.out");
    }
    personWrites();
    // The canned engine committed (files and outcome written) and is still running (redesign r1).
    if (writing.FAKE_ENGINE_HANG_AFTER === "1") hang("engine");
    exit(Number(env.FAKE_ENGINE_EXIT));
  }
  const result = spawnSync("node", ["--require", ${JSON.stringify(engineStdio)}, ${JSON.stringify(engineCli)}, ...rest.slice(1).map(translate)], { stdio: "inherit", env: engineEnv });
  if (writing.FAKE_ENGINE_KILL_STAGE && result.signal === "SIGKILL") hang("engine-killed");
  // FAKE_PLAN_OUTCOME_PATCH: the same, for the plan run only (#1984: a plan that no longer matches the folder).
  const outcomePatch = planRun ? env.FAKE_PLAN_OUTCOME_PATCH : writing.FAKE_OUTCOME_PATCH;
  if (outcomePatch) {
    // Make the real engine's outcome name another profile / ask for the model download.
    const outcomeAt = rest.indexOf("--outcome");
    const file = translate(rest[outcomeAt + 1]);
    const patch = JSON.parse(outcomePatch);
    const present = new Set();
    const lines = fs.readFileSync(file, "utf8").split("\\n").filter(Boolean).map((line) => {
      const key = line.slice(0, line.indexOf("="));
      present.add(key);
      return key in patch ? key + "=" + patch[key] : line;
    });
    // #1998: a key the engine did not write is appended, so a test can stand in for a plan run that asked Configure's questions
    // (configure=1, with the chosen profile and scanner) while the real engine does the rest. Rewriting an existing key is unchanged.
    for (const key of Object.keys(patch)) if (!present.has(key)) lines.push(key + "=" + patch[key]);
    fs.writeFileSync(file, lines.join("\\n") + "\\n", { mode: 0o600 });
  }
  personWrites();
  // The real engine committed (files and outcome written) and is still running (O-R4).
  if (writing.FAKE_ENGINE_HANG_AFTER === "1") hang("engine");
  // The real engine committed; docker run still exits non-zero (#1456 follow-up).
  if (writing.FAKE_ENGINE_REAL_THEN_EXIT !== undefined) exit(Number(env.FAKE_ENGINE_REAL_THEN_EXIT));
  if (result.signal === "SIGKILL") exit(137);
  exit(result.status === null ? 1 : result.status);
}

function compose() {
  if (argv[1] === "version") exit(env.FAKE_COMPOSE_MISSING === "1" ? 1 : 0);
  if (env.FAKE_COMPOSE_STRICT === "1") {
    // Behave like Compose: a project loaded from a compose file needs ORBIT_IMAGE,
    // from --env-file or the environment; asked only for a project name from a
    // directory without a compose file, it carries on.
    const directoryFlag = flagValue("--project-directory");
    const fileFlag = flagValue("-f") ?? flagValue("--file");
    const composeFile = fileFlag ?? (directoryFlag ? directoryFlag + "/docker-compose.yml" : "docker-compose.yml");
    const found = fs.existsSync(composeFile);
    if (env.FAKE_STATE_DIR) fs.appendFileSync(env.FAKE_STATE_DIR + "/strict-log", JSON.stringify({ cwd: process.cwd(), argv: argv.slice(1), found }) + "\\n");
    if (found) {
      let image = env.ORBIT_IMAGE ?? "";
      const envFile = flagValue("--env-file");
      if (!image && envFile && fs.existsSync(envFile)) {
        const match = /^ORBIT_IMAGE=(.+)$/m.exec(fs.readFileSync(envFile, "utf8"));
        if (match) image = match[1];
      }
      if (!image) {
        process.stderr.write('error while interpolating services.orbit-app.image: required variable ORBIT_IMAGE is missing a value\\n');
        exit(1);
      }
    }
  }
  const sub = argv.find((arg, i) => i > 0 && !arg.startsWith("-") && !["--project-name", "--env-file", "--profile"].includes(argv[i - 1]));
  const after = argv.slice(argv.indexOf(sub) + 1);
  // #1987 (opt-in): every compose call with the ORBIT_IMAGE it was given, so a test can tell which build each call named.
  // #1988 ruling T: and the staging-named entries in the folder at that call (the rollback's "do not start" guard).
  if (env.FAKE_COMPOSE_TRACE === "1" && env.FAKE_STATE_DIR) {
    let staging = [];
    try { staging = fs.readdirSync(".").filter((name) => name.startsWith(".orbit-install-staging")).sort(); } catch {}
    fs.appendFileSync(stateFile("compose-trace.jsonl"), JSON.stringify({ argv: argv.slice(1), sub, orbitImage: env.ORBIT_IMAGE ?? null, staging }) + "\\n");
  }
  if (argv.includes("orbit-ollama-model-pull") && (sub === "run" || sub === "up")) {
    // The model download as a one-off service (#1474); real Compose prints its words on stderr.
    if (env.FAKE_STATE_DIR) {
      // The container the client started: it outlives its client (Docker does not stop it when the client dies).
      const name = flagValue("--name") ?? (flagValue("--project-name") + "-orbit-ollama-model-pull-run-" + process.pid);
      // Docker refuses a second container under a name that is already in use, running or not.
      const taken = fs.existsSync(env.FAKE_STATE_DIR + "/model-pull-running") ? fs.readFileSync(env.FAKE_STATE_DIR + "/model-pull-running", "utf8").split("\\n") : [];
      if (taken.includes(name)) {
        process.stderr.write('Error response from daemon: Conflict. The container name "/' + name + '" is already in use\\n');
        exit(1);
      }
      fs.appendFileSync(env.FAKE_STATE_DIR + "/model-pull-running", name + "\\n");
      fs.appendFileSync(env.FAKE_STATE_DIR + "/model-pull-started", name + "\\n");
    }
    if (env.FAKE_HANG_MODEL_PULL === "1") hang("modelpull");
    // Finished normally: run --rm removes its container.
    if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/model-pull-running", "");
    if (env.FAKE_MODEL_PULL_FAIL === "1") {
      if (env.FAKE_MODEL_PULL_STDERR) process.stderr.write(env.FAKE_MODEL_PULL_STDERR);
      exit(1);
    }
    exit(0);
  }
  // #1986: the measuring one-off (compose run, orbit-app, update --measure). It records its argv in measure-oneoff.jsonl and
  // exits FAKE_MEASURE_EXIT (default 0). Its stdout is FAKE_MEASURE_SCRIPT, a JSON list of steps run in order
  // ({"out": text} prints, {"fill": {"text": t, "times": n}} prints t n times (a line too long for an environment variable), {"sleepMs": n} waits,
  // {"hang": true} blocks until a signal kills it, after writing hung-measure to the state dir),
  // else FAKE_MEASURE_STDOUT, else the database line and 1 MiB each of database and documents (a non-zero exit: the database line only).
  // FAKE_MEASURE_STDERR is printed to stderr at the end.
  if (sub === "run" && argv.includes("orbit-app") && argv.includes("--measure")) {
    if (env.FAKE_STATE_DIR) fs.appendFileSync(env.FAKE_STATE_DIR + "/measure-oneoff.jsonl", JSON.stringify({ argv: argv.slice(1), orbitImage: env.ORBIT_IMAGE, composeFile: env.COMPOSE_FILE }) + "\\n");
    const measureExit = Number(env.FAKE_MEASURE_EXIT ?? 0);
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    // Written synchronously, all of it: process.stdout queues what a full pipe will not take, and exit() would drop
    // the queue (everything past the first 64 KB the installer's reader had not yet taken).
    const put = (text) => {
      const bytes = Buffer.from(text);
      for (let at = 0; at < bytes.length; ) {
        try {
          at += fs.writeSync(1, bytes, at);
        } catch (error) {
          if (error.code !== "EAGAIN") throw error;
          sleep(5);
        }
      }
    };
    if (env.FAKE_MEASURE_SCRIPT) {
      for (const step of JSON.parse(env.FAKE_MEASURE_SCRIPT)) {
        if (step.out !== undefined) put(step.out);
        if (step.fill !== undefined) put(String(step.fill.text).repeat(step.fill.times));
        if (step.sleepMs) sleep(step.sleepMs);
        if (step.hang) hang("measure");
      }
    } else {
      put(env.FAKE_MEASURE_STDOUT ?? (measureExit !== 0 ? "update-measure: database\\n" : "update-measure: database\\nupdate-measure: sizes database=1048576 documents=1048576\\n"));
    }
    if (env.FAKE_MEASURE_STDERR) process.stderr.write(env.FAKE_MEASURE_STDERR);
    exit(measureExit);
  }
  // #1779: the update readiness one-off (compose run, orbit-app, update --preflight).
  // It records its argv and the ORBIT_IMAGE it was given, prints FAKE_READINESS_STDOUT / FAKE_READINESS_STDERR and exits FAKE_READINESS_EXIT (default 0).
  if (sub === "run" && argv.includes("orbit-app")) {
    if (env.FAKE_STATE_DIR) fs.appendFileSync(env.FAKE_STATE_DIR + "/readiness-oneoff.jsonl", JSON.stringify({ argv: argv.slice(1), orbitImage: env.ORBIT_IMAGE, composeFile: env.COMPOSE_FILE }) + "\\n");
    // #1986: unset, the one-off answers ready and nothing more (the preflight measures nothing; the sizes come from the measuring one-off);
    // unset with a non-zero FAKE_READINESS_EXIT, it prints nothing, as a preflight that failed before its ready line.
    const readinessFailed = Number(env.FAKE_READINESS_EXIT ?? 0) !== 0;
    out(env.FAKE_READINESS_STDOUT ?? (readinessFailed ? "" : "update-preflight: ready\\n"));
    if (env.FAKE_READINESS_STDERR) process.stderr.write(env.FAKE_READINESS_STDERR);
    exit(Number(env.FAKE_READINESS_EXIT ?? 0));
  }
  // #1170: the scanner-off stop of a hidden orbit-clamav (compose rm -s -f).
  if (sub === "rm" && env.FAKE_COMPOSE_RM_FAIL === "1") exit(1);
  // #1987: the rollback's own stop of the whole stack (after the update's start) marks the rollback for the knobs below.
  if (sub === "stop" && env.FAKE_STATE_DIR && (fs.existsSync(stateFile("up-called")) || env.FAKE_COMPOSE_CONFIG_FAIL === "1") && !after.some((arg) => arg.startsWith("orbit-"))) fs.writeFileSync(stateFile("rollback-stop"), "");
  // #1987 (decision D): once the rollback has begun, a stop that names services fails.
  if (sub === "stop" && env.FAKE_COMPOSE_STOP_SERVICES_FAIL === "1" && fs.existsSync(stateFile("rollback-stop")) && after.some((arg) => arg.startsWith("orbit-"))) exit(1);
  // #1542: a dropped service that cannot be stopped.
  if (sub === "stop" && env.FAKE_COMPOSE_STOP_FAIL === "1") exit(1);
  // #1987: only a stop of the whole stack (no service named) fails.
  if (sub === "stop" && env.FAKE_COMPOSE_STOP_ALL_FAIL === "1" && !after.some((arg) => arg.startsWith("orbit-"))) exit(1);
  if (["rm", "stop", "kill"].includes(sub) && env.FAKE_STATE_DIR) {
    // Scoped to a service: only that service's container goes (the fake models just the model-pull one).
    const services = after.filter((arg) => !arg.startsWith("-"));
    if (services.includes("orbit-ollama-model-pull")) fs.writeFileSync(env.FAKE_STATE_DIR + "/model-pull-running", "");
    exit(0);
  }
  // #1985: install.sh starts Orbit again itself after a failed backup (compose start orbit-app).
  // #2028 review: kill points in the forward run's start step, the only start of the whole stack (no service named):
  // FAKE_HANG_START_ALL=before holds before the start does anything (the guard is already gone); =after holds once
  // the start has been done (hung-start-all), until the test kills the run.
  if (sub === "start" && !after.some((arg) => arg.startsWith("orbit-")) && env.FAKE_HANG_START_ALL === "before") hang("start-all");
  if (sub === "start" && !after.some((arg) => arg.startsWith("orbit-")) && env.FAKE_HANG_START_ALL === "after" && env.FAKE_COMPOSE_START_FAIL !== "1") hang("start-all");
  // #2050: in an update run the only start of the whole stack is the rollback's step 5. Each one writes start-all-called;
  // FAKE_START_ALL_HOOK, a bash command, runs in the folder at each before it answers; FAKE_COMPOSE_START_ALL_FAIL=1 fails it.
  if (sub === "start" && !after.some((arg) => arg.startsWith("orbit-"))) {
    if (env.FAKE_STATE_DIR) fs.writeFileSync(stateFile("start-all-called"), "");
    if (env.FAKE_START_ALL_HOOK) spawnSync("bash", ["-c", env.FAKE_START_ALL_HOOK], { stdio: "ignore" });
    if (env.FAKE_COMPOSE_START_ALL_FAIL === "1") exit(1);
  }
  if (sub === "start") exit(env.FAKE_COMPOSE_START_FAIL === "1" ? 1 : 0);
  if (sub === "logs") {
    // Container logs carry secrets (the claim code, database passwords): the installer must never ask.
    out("SECRET-LOG-LINE\\n");
    exit(0);
  }
  if (sub === "ps") {
    if (after.includes("-q") || after.includes("--quiet")) {
      const service = after.filter((arg) => !arg.startsWith("-")).at(-1);
      const container = json("FAKE_CONTAINERS", {})[service];
      if (service && !(container && container.status === "missing")) out(flagValue("--project-name") + "-" + service + "-1\\n");
    }
    exit(0);
  }
  // #1987 (decisions D, E): config --services answers FAKE_COMPOSE_SERVICES (comma-separated; default the four below),
  // plain config prints service blocks with image: lines (FAKE_CONFIG_IMAGES, comma-separated; default the ORBIT_IMAGE the call was given and one other).
  // FAKE_COMPOSE_SERVICES_FAIL=1 and FAKE_CONFIG_IMAGES_FAIL=1 fail the listing once the rollback has begun.
  if (sub === "config" && after.includes("--services")) {
    if (env.FAKE_COMPOSE_SERVICES_FAIL === "1" && fs.existsSync(stateFile("rollback-stop"))) exit(1);
    out((env.FAKE_COMPOSE_SERVICES ?? "orbit-db,orbit-app,orbit-clamav,orbit-mail").split(",").join("\\n") + "\\n");
    exit(0);
  }
  // Plain config (no -q/--quiet): Compose v2.0/v2.1 have no config --images, so the images are the image: lines of the
  // rendered file, one service block each. FAKE_CONFIG_IMAGES (comma-separated) names them. Quiet validation prints nothing.
  if (sub === "config" && !after.includes("-q") && !after.includes("--quiet") && !after.some((arg) => arg.startsWith("--") && arg !== "--no-interpolate")) {
    if (env.FAKE_CONFIG_IMAGES_FAIL === "1" && fs.existsSync(stateFile("rollback-stop"))) exit(1);
    if (env.FAKE_COMPOSE_CONFIG_FAIL === "1" && !fs.existsSync(stateFile("rollback-stop"))) exit(1);
    const images = (env.FAKE_CONFIG_IMAGES ?? composeImage() + ",docker.io/library/postgres:16-fake").split(",");
    out("services:\\n" + images.map((image, index) => "  orbit-fake" + index + ":\\n    image: " + image + "\\n    restart: unless-stopped\\n").join(""));
    exit(0);
  }
  if (sub === "config") exit(env.FAKE_COMPOSE_CONFIG_FAIL === "1" && !fs.existsSync(stateFile("rollback-stop")) ? 1 : 0);
  if (sub === "pull") {
    if ((env.FAKE_HANG_PULL ?? "") === after[0]) hang("pull");
    const failing = (env.FAKE_COMPOSE_PULL_FAIL ?? "") === after[0];
    if (failing && env.FAKE_COMPOSE_PULL_STDERR) process.stderr.write(env.FAKE_COMPOSE_PULL_STDERR);
    exit(failing ? 1 : 0);
  }
  if (sub === "up" && after.includes("--no-start")) {
    // #1987: the rollback's create-only up. None of the start knobs below apply to it; FAKE_COMPOSE_UP_NO_START_FAIL=1 fails it.
    if (env.FAKE_STATE_DIR) fs.writeFileSync(stateFile("no-start-called"), "");
    // #1988 ruling T: FAKE_HANG_NO_START_UP=1: the rollback's create-only up hangs (hung-no-start-up holds its pid), so a
    // test can kill the run in its containers step.
    if (env.FAKE_HANG_NO_START_UP === "1") hang("no-start-up");
    if (env.FAKE_COMPOSE_UP_NO_START_FAIL === "1") exit(1);
    if (env.FAKE_STATE_DIR) fs.writeFileSync(stateFile("stack-image"), composeImage());
    exit(0);
  }
  if (sub === "up") {
    if (env.FAKE_STATE_DIR) fs.writeFileSync(stateFile("stack-image"), composeImage());
    // #1987: FAKE_UP_HOOK, a bash command run once, in the folder, at the first start (to change the folder or its files copy mid-update).
    if (env.FAKE_UP_HOOK && env.FAKE_STATE_DIR && !fs.existsSync(stateFile("up-hook-ran"))) {
      fs.writeFileSync(stateFile("up-hook-ran"), "");
      spawnSync("bash", ["-c", env.FAKE_UP_HOOK], { stdio: "ignore" });
    }
    // #1817: what the stack's configuration says at the moment of each start, so a test can tell the order the SMTP lines were retired in.
    {
      const read = (name) => (fs.existsSync(name) ? fs.readFileSync(name, "utf8") : "");
      const environment = read(".env-orbit");
      const state = {
        smtpLines: /^SMTP_/m.test(environment),
        overlayListed: /^COMPOSE_FILE=.*docker-compose\\.mail\\.yml/m.test(environment),
        secretPresent: fs.existsSync(".orbit-secrets/smtp-password"),
      };
      if (env.FAKE_STATE_DIR) fs.appendFileSync(env.FAKE_STATE_DIR + "/up-trace.jsonl", JSON.stringify(state) + "\\n");
      // Compose refuses to start when the mail overlay is listed in COMPOSE_FILE and the secret file it declares is missing (#1789 D-S3).
      {
        const listed = /^COMPOSE_FILE=(.*)$/m.exec(environment)?.[1] ?? env.COMPOSE_FILE ?? "";
        if (/docker-compose\\.mail\\.yml/.test(listed) && !state.secretPresent) {
          process.stderr.write("secret file ./.orbit-secrets/smtp-password not found: no such file or directory\\n");
          exit(1);
        }
      }
      // A crash after the SMTP lines left .env-orbit: every start from then on fails.
      if (env.FAKE_UP_FAIL_AFTER_SMTP_RETIRED === "1" && !state.smtpLines && !state.overlayListed) exit(1);
    }
    // R6-2: docker volume ls fails only once compose up has been tried (the pre-flight listing succeeds).
    if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/up-called", "");
    // A failed first start that still created its database volume.
    if (env.FAKE_UP_CREATES_VOLUME === "1" && env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/created-volume", flagValue("--project-name") + "_orbit-db-data");
    // #1455/#1456 hooks: every volume the stack would create, Docker's own
    // words on stderr, and (for down) whether the Compose file was still there.
    if (env.FAKE_UP_CREATES_ALL_VOLUMES === "1" && env.FAKE_STATE_DIR) {
      const project = flagValue("--project-name");
      fs.writeFileSync(env.FAKE_STATE_DIR + "/created-volumes", ["orbit-db-data", "orbit-clamav-data", "orbit-documents-data"].map((name) => project + "_" + name).join("\\n") + "\\n");
    }
    if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/containers", ["orbit-db", "orbit-app"].map((name) => flagValue("--project-name") + "-" + name + "-1\\n").join(""));
    // A file the person adds to the folder while the stack starts (O-S1).
    if (env.FAKE_UP_ADDS_FILE) {
      const added = JSON.parse(env.FAKE_UP_ADDS_FILE);
      fs.writeFileSync(added.path, added.content);
    }
    if (env.FAKE_COMPOSE_UP_STDERR) process.stderr.write(env.FAKE_COMPOSE_UP_STDERR);
    if (env.FAKE_SNAPSHOT_ROOTS && env.FAKE_STATE_DIR) {
      // Where the rollback copy lives while the stack starts (#1456 follow-up).
      const roots = JSON.parse(env.FAKE_SNAPSHOT_ROOTS);
      const list = (dir) => {
        const found = [];
        const walk = (current) => {
          let names = [];
          try { names = fs.readdirSync(current); } catch { return; }
          for (const name of names) {
            const path = current + "/" + name;
            const stats = fs.lstatSync(path);
            found.push({ path, name, mode: (stats.mode & 0o777).toString(8), directory: stats.isDirectory() });
            if (stats.isDirectory()) walk(path);
          }
        };
        walk(dir);
        return found;
      };
      // Every root named (tmp, xdg, and the target folder for redesign r5 B2), listed by its key.
      fs.writeFileSync(env.FAKE_STATE_DIR + "/snapshot.json", JSON.stringify(Object.fromEntries(Object.entries(roots).map(([key, root]) => [key, list(root)]))));
    }
    // #1518: a start that never ends, and one that takes a while and records that it ran to the end (it must not be cut).
    if (env.FAKE_HANG_UP === "1") hang("up");
    if (env.FAKE_UP_DELAY) {
      if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/hung-up", String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(env.FAKE_UP_DELAY) * 1000);
      if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/up-finished", "");
    }
    exit(env.FAKE_COMPOSE_UP_FAIL === "1" ? 1 : 0);
  }
  if (sub === "down") {
    if (env.FAKE_HANG_DOWN === "1") hang("down");
    // A slow but healthy down: answers after this many seconds; on the timeout shim (#2039) it takes them as
    // simulated seconds instead, and answers at once.
    if (env.FAKE_DOWN_DELAY && env.ORBIT_TIMEOUT_SHIM_DIR) fs.writeFileSync(env.ORBIT_TIMEOUT_SHIM_DIR + "/simulated-down" + shimCall, env.FAKE_DOWN_DELAY + "\\n");
    else if (env.FAKE_DOWN_DELAY) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(env.FAKE_DOWN_DELAY) * 1000);
    if (env.FAKE_STATE_DIR) fs.appendFileSync(env.FAKE_STATE_DIR + "/down-log", (fs.existsSync("docker-compose.yml") ? "compose-file-present" : "compose-file-missing") + "\\n");
    if (env.FAKE_COMPOSE_DOWN_FAIL === "1") exit(1);
    if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/model-pull-running", "");
    if (env.FAKE_STATE_DIR) fs.writeFileSync(env.FAKE_STATE_DIR + "/containers", "");
    exit(0);
  }
  if (sub === "exec") {
    // A probe is named by what it reaches: the service, or orbit-tika for
    // the probe the application runs against Tika.
    const text = after.join(" ");
    // #1817: orbit mail-sending-status run in the app container. FAKE_MAIL_SENDING_STATUS is its stdout line, FAKE_MAIL_SENDING_STATUS_EXIT its exit status (default 0); unset, the command does not exist (an older image) and exits 1.
    if (text.includes("mail-sending-status")) {
      if (env.FAKE_MAIL_SENDING_STATUS === undefined) exit(1);
      // #1834: FAKE_MAIL_SENDING_STATUS_AFTER_SECRET_GONE answers instead once .orbit-secrets/smtp-password is deleted: the re-check after the retirement (its exit status is FAKE_MAIL_SENDING_STATUS_AFTER_SECRET_GONE_EXIT, default 0).
      if (env.FAKE_MAIL_SENDING_STATUS_AFTER_SECRET_GONE !== undefined && !fs.existsSync(".orbit-secrets/smtp-password")) {
        out(env.FAKE_MAIL_SENDING_STATUS_AFTER_SECRET_GONE + "\\n");
        exit(Number(env.FAKE_MAIL_SENDING_STATUS_AFTER_SECRET_GONE_EXIT ?? 0));
      }
      out(env.FAKE_MAIL_SENDING_STATUS + "\\n");
      exit(Number(env.FAKE_MAIL_SENDING_STATUS_EXIT ?? 0));
    }
    const probe = ["orbit-tika", "orbit-ollama", "orbit-clamav", "orbit-db", "orbit-app"].find((name) => text.includes(name));
    // FAKE_HANG_PROBE_AFTER_UP=1 hangs the probe only once up has been called, so a pre-engine readiness probe (#1779) is not caught.
    if (env.FAKE_HANG_PROBE && env.FAKE_HANG_PROBE === probe && (env.FAKE_HANG_PROBE_AFTER_UP !== "1" || fs.existsSync((env.FAKE_STATE_DIR ?? "/nonexistent") + "/up-called"))) hang("probe");
    // #1987: knobs keyed by the image the stack was created from (forStackImage), so the new build and the previous one can differ.
    // FAKE_HANG_PROBE_FOR_IMAGE {ref: probe} hangs that probe; FAKE_PROBE_FAIL_FOR_IMAGE {ref: "probe,probe"} fails those.
    if (probe && forStackImage("FAKE_HANG_PROBE_FOR_IMAGE") === probe) hang("probe");
    if (probe && String(forStackImage("FAKE_PROBE_FAIL_FOR_IMAGE") ?? "").split(",").includes(probe)) exit(1);
    if (after.at(-1) === "true") exit(env.FAKE_APP_RUNNING === "1" ? 0 : 1);
    // FAKE_PROBE_FAIL_AFTER_UP: probes that fail only once up has been called, so the probes that run before the engine (the plan's database check, the readiness one-off of #1779 and #1986) still pass.
    // Either a list of probes (#1985), or "1" to apply FAKE_PROBE_FAIL's list only once up has been called (#1986).
    const upCalled = fs.existsSync((env.FAKE_STATE_DIR ?? "/nonexistent") + "/up-called");
    const failAfterUp = env.FAKE_PROBE_FAIL_AFTER_UP ?? "";
    if ((env.FAKE_PROBE_FAIL ?? "").split(",").includes(probe) && (failAfterUp !== "1" || upCalled)) exit(1);
    if (failAfterUp !== "1" && failAfterUp.split(",").includes(probe) && upCalled) exit(1);
    // #2050: FAKE_PROBE_FAIL_AFTER_START_ALL: probes (comma-separated) that fail once a start of the whole stack has run.
    if (probe && (env.FAKE_PROBE_FAIL_AFTER_START_ALL ?? "").split(",").includes(probe) && fs.existsSync(stateFile("start-all-called"))) exit(1);
    const transient = json("FAKE_PROBE_FAIL_TIMES", {})[probe];
    if (transient !== undefined && env.FAKE_STATE_DIR) {
      const counter = env.FAKE_STATE_DIR + "/probe-" + probe;
      const seen = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
      fs.writeFileSync(counter, String(seen + 1));
      if (seen < transient) exit(1);
    }
    // #1987: the application's health probe runs for real, its fetch answered from FAKE_HEALTH_ANSWERS
    // ({ref or "*": [{status, body}, ...]}, one per probe of that image, the last repeating; a missing body
    // is a response that is not JSON). Unset, every answer is 200 {status: "ready", service: "orbit"}.
    // Each probe is logged to health-log.jsonl with the image it reached.
    if (probe === "orbit-app" && text.includes("/api/health") && after.includes("-e")) {
      const script = after[after.indexOf("-e") + 1];
      const image = stackImage();
      const answers = forStackImage("FAKE_HEALTH_ANSWERS") ?? [{ status: 200, body: { status: "ready", service: "orbit" } }];
      const counter = stateFile("health-count-" + require("node:crypto").createHash("sha256").update(image).digest("hex").slice(0, 16));
      const seen = env.FAKE_STATE_DIR && fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
      if (env.FAKE_STATE_DIR) fs.writeFileSync(counter, String(seen + 1));
      const answer = answers[Math.min(seen, answers.length - 1)];
      const body = answer.body === undefined ? "Promise.reject(new SyntaxError(\\"not JSON\\"))" : "Promise.resolve(" + JSON.stringify(answer.body) + ")";
      const prelude = "globalThis.fetch = () => Promise.resolve({ status: " + JSON.stringify(answer.status) + ", json: () => " + body + " });";
      const run = spawnSync(process.execPath, ["-e", prelude + ";" + script], { stdio: "ignore", timeout: 10000 });
      const code = run.status ?? 1;
      if (env.FAKE_STATE_DIR) fs.appendFileSync(stateFile("health-log.jsonl"), JSON.stringify({ image, index: seen, answer, exit: code, upCalled }) + "\\n");
      exit(code);
    }
    exit(0);
  }
  process.stderr.write("fake docker: unsupported compose " + argv.join(" ") + "\\n");
  exit(1);
}

switch (argv[0]) {
  case "compose":
    compose();
    break;
  case "pull":
    if (env.FAKE_PULL_FAIL === "1" && env.FAKE_PULL_STDERR) process.stderr.write(env.FAKE_PULL_STDERR);
    exit(env.FAKE_PULL_FAIL === "1" ? 1 : 0);
    break;
  case "image": {
    const format = flagValue("--format") ?? "";
    if (env.FAKE_INSPECT_FAIL && format.includes(env.FAKE_INSPECT_FAIL)) exit(1);
    if (argv[1] === "inspect") {
      const reference = argv[argv.length - 1];
      if (fs.existsSync(stateFile("up-called")) && (env.FAKE_IMAGE_GONE_AFTER_UP ?? "").split(",").includes(reference)) {
        process.stderr.write("Error response from daemon: No such image: " + reference + "\\n");
        exit(1);
      }
      if (/^\\{\\{\\s*\\.Id\\s*\\}\\}$/.test(format.trim())) {
        const id = imageIdOf(reference);
        if (id === "unreadable") {
          process.stderr.write("Error response from daemon: permission denied\\n");
          exit(1);
        }
        out(id + "\\n");
        exit(0);
      }
    }
    if (format.includes("RepoDigests")) out((env.FAKE_REPO_DIGEST ?? argv[argv.length - 1]) + "\\n");
    else if (format.includes("org.opencontainers.image.revision")) out((env.FAKE_DOCKER_REVISION ?? "") + "\\n");
    else if (format.includes("org.opencontainers.image.version")) out((env.FAKE_DOCKER_VERSION ?? "") + "\\n");
    else if (format.includes("io.orbit.deployment-assets")) out((env.FAKE_ASSETS_LABEL ?? "/opt/orbit/deploy") + "\\n");
    exit(0);
    break;
  }
  case "run":
    if (argv.includes("--banner")) {
      if (env.FAKE_BANNER_FAIL === "1") exit(1);
      out("ORBIT FAKE BANNER\\n");
      exit(0);
    }
    // #1988: FAKE_HANG_ENGINE_RUN=plan|planned stops the installer at its plan run, or at its apply run, until a signal kills it.
    if ((env.FAKE_HANG_ENGINE_RUN === "plan" && argv.includes("--plan")) || (env.FAKE_HANG_ENGINE_RUN === "planned" && argv.includes("--planned"))) hang("engine-run");
    runEngine();
    break;
  case "volume":
    if (argv[1] === "ls") {
      if (env.FAKE_HANG_VOLUME_LS_AFTER_UP === "1" && fs.existsSync((env.FAKE_STATE_DIR ?? "/nonexistent") + "/up-called")) hang("volume-ls");
      if (env.FAKE_VOLUME_LS_FAIL === "1") exit(1);
      // #1987 (decision A): the listing the rollback makes (after its own stop of the stack) fails, or finds the volume gone.
      const inRollback = fs.existsSync((env.FAKE_STATE_DIR ?? "/nonexistent") + "/rollback-stop");
      if (inRollback && env.FAKE_VOLUME_LS_FAIL_IN_ROLLBACK === "1") exit(1);
      if (env.FAKE_VOLUME_LS_FAIL_AFTER_UP === "1" && fs.existsSync((env.FAKE_STATE_DIR ?? "/nonexistent") + "/up-called")) exit(1);
      const filter = (flagValue("--filter") ?? "").replace(/^name=/, "");
      const createdPath = (env.FAKE_STATE_DIR ?? "/nonexistent") + "/created-volume";
      if (fs.existsSync(createdPath)) volumes.push(fs.readFileSync(createdPath, "utf8"));
      const createdAllPath = (env.FAKE_STATE_DIR ?? "/nonexistent") + "/created-volumes";
      if (fs.existsSync(createdAllPath)) volumes.push(...fs.readFileSync(createdAllPath, "utf8").split("\\n").filter(Boolean));
      if (filter.startsWith("^")) {
        const exact = filter.slice(1, -1);
        if (env.FAKE_VOLUME_GONE !== "1" && !(inRollback && env.FAKE_VOLUME_GONE_IN_ROLLBACK === "1") && volumes.includes(exact)) out(exact + "\\n");
      } else {
        for (const volume of volumes) if (volume.includes(filter)) out(volume + "\\n");
      }
      exit(0);
    }
    if (argv[1] === "inspect") {
      const volume = argv[argv.length - 1];
      const labels = json("FAKE_VOLUME_LABELS", {});
      const project = volume.replace(/_orbit-db-data$/, "");
      out((labels[volume] ?? project + "|orbit-db-data") + "\\n");
      exit(0);
    }
    if (argv[1] === "rm") {
      if (env.FAKE_HANG_VOLUME_RM === "1") hang("volume-rm");
      if (env.FAKE_VOLUME_RM_FAIL === "1") {
        process.stderr.write("fake docker: volume is in use\\n");
        exit(1);
      }
      // A removed volume is gone for the next run sharing FAKE_STATE_DIR.
      const names = argv.slice(2).filter((arg) => !arg.startsWith("-"));
      for (const file of ["created-volume", "created-volumes"]) {
        const path = (env.FAKE_STATE_DIR ?? "/nonexistent") + "/" + file;
        if (!fs.existsSync(path)) continue;
        const left = fs.readFileSync(path, "utf8").split("\\n").filter((line) => line && !names.includes(line));
        fs.writeFileSync(path, left.map((line) => line + "\\n").join(""));
      }
      exit(0);
    }
    break;
  case "rm":
  case "stop":
  case "kill": {
    // docker rm -f / stop / kill <container>: the named container is no longer running.
    const names = argv.slice(1).filter((arg) => !arg.startsWith("-"));
    const path = (env.FAKE_STATE_DIR ?? "/nonexistent") + "/model-pull-running";
    if (fs.existsSync(path)) fs.writeFileSync(path, fs.readFileSync(path, "utf8").split("\\n").filter((line) => line && !names.includes(line)).map((line) => line + "\\n").join(""));
    exit(0);
    break;
  }
  // #1985: a bundled asset read out of a container made from the image (docker create, then docker cp <id>:/opt/orbit/deploy/<file> <dest>).
  case "create":
    out("fake-bundle-container\\n");
    exit(0);
    break;
  case "cp": {
    const [source, destination] = argv.slice(1).filter((arg) => !arg.startsWith("-"));
    const parts = (source ?? "").split(":/opt/orbit/deploy/");
    const file = parts.length === 2 && parts[1] ? env.FAKE_ASSETS_ROOT + "/" + parts[1] : "";
    if (!file || !fs.existsSync(file) || !destination) exit(1);
    fs.copyFileSync(file, destination);
    exit(0);
    break;
  }
  case "logs":
    out("SECRET-LOG-LINE\\n");
    exit(0);
    break;
  case "ps": {
    const filter = flagValue("--filter") ?? "";
    // The label-only listing (#1576): FAKE_WORKING_DIR_LABELS answers it, FAKE_WORKING_DIR_LABELS_FAIL=1 makes it fail.
    const listFormat = flagValue("--format") ?? "";
    if (listFormat.includes("working_dir") && !listFormat.includes(".ID") && (env.FAKE_WORKING_DIR_LABELS !== undefined || env.FAKE_WORKING_DIR_LABELS_FAIL === "1")) {
      if (env.FAKE_WORKING_DIR_LABELS_FAIL === "1") exit(1);
      out(env.FAKE_WORKING_DIR_LABELS);
      exit(0);
    }
    out(json("FAKE_PS", {})[filter] ?? "");
    exit(0);
    break;
  }
  case "inspect": {
    // #1987: FAKE_INSPECT_DELAY_MS: once the rollback's create-only up ran, the first container inspect writes
    // hung-inspect, takes that long, then writes inspect-finished (a held step that is slow, not hung).
    if (env.FAKE_INSPECT_DELAY_MS && env.FAKE_STATE_DIR && fs.existsSync(stateFile("no-start-called")) && !fs.existsSync(stateFile("hung-inspect"))) {
      fs.writeFileSync(stateFile("hung-inspect"), String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(env.FAKE_INSPECT_DELAY_MS));
      fs.writeFileSync(stateFile("inspect-finished"), "");
    }
    // Container facts per scenario (FAKE_CONTAINERS), answered for any --format template.
    const containers = json("FAKE_CONTAINERS", null);
    const target = argv[argv.length - 1];
    const service = ["orbit-clamav", "orbit-tika", "orbit-ollama", "orbit-db", "orbit-app"].find((name) => target.includes(name));
    // #1987: the ID of the image a container was made from ({{.Image}}): FAKE_CONTAINER_IMAGE_IDS {ref or "*": id}
    // for the stack's image, else that image's own ID (imageIdOf), so by default orbit-app runs the target.
    const containerImageId = () => {
      const override = forStackImage("FAKE_CONTAINER_IMAGE_IDS");
      if (override !== undefined) return override;
      return service === "orbit-app" ? imageIdOf(stackImage()) : imageIdOf("fake-" + service);
    };
    if (!containers && service && /^\\{\\{\\s*\\.Image\\s*\\}\\}$/.test((flagValue("--format") ?? flagValue("-f") ?? "").trim())) {
      out(containerImageId() + "\\n");
      exit(0);
    }
    // #1987: with no scenario the update gate's two reads on orbit-app answer a healthy container (empty counts as unreadable).
    if (!containers && service === "orbit-app") {
      const fmt = (flagValue("--format") ?? flagValue("-f") ?? "").trim();
      if (/^\\{\\{\\s*\\.State\\.Status\\s*\\}\\}$/.test(fmt)) { out("running\\n"); exit(0); }
      if (/^\\{\\{\\s*\\.RestartCount\\s*\\}\\}$/.test(fmt)) { out("0\\n"); exit(0); }
    }
    if (containers && service) {
      // byImage: {ref: facts} replaces the service's facts while the stack runs that image (#1987).
      const base = containers[service] ?? { status: "running" };
      const container = { ...base, ...((base.byImage ?? {})[stackImage()] ?? {}) };
      if (container.status === "missing") {
        process.stderr.write("Error: No such object: " + target + "\\n");
        exit(1);
      }
      const values = {
        "State.Status": container.status,
        "State.Running": String(container.status === "running"),
        "State.ExitCode": String(container.exitCode ?? 0),
        "State.OOMKilled": String(container.oom ?? false),
        RestartCount: String(container.restarts ?? 0),
        "State.Health.Status": container.health ?? "none",
        "State.Error": container.error ?? "",
        Image: containerImageId(),
      };
      const format = flagValue("--format") ?? flagValue("-f") ?? "";
      // #1987: restartsUnreadable: a read of RestartCount fails, as Docker's would.
      if (container.restartsUnreadable && format.includes("RestartCount")) {
        process.stderr.write("Error: template: :1: cannot read RestartCount (fake)\\n");
        exit(1);
      }
      // #1987: FAKE_RESTART_AFTER_PROBES {ref: n}: orbit-app's RestartCount reads 0 until n health probes of that image were answered, then 1.
      const restartAfter = service === "orbit-app" ? forStackImage("FAKE_RESTART_AFTER_PROBES") : undefined;
      if (restartAfter !== undefined) {
        const counter = stateFile("health-count-" + require("node:crypto").createHash("sha256").update(stackImage()).digest("hex").slice(0, 16));
        const answered = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
        values.RestartCount = String(answered >= restartAfter ? 1 : 0);
      }
      if (container.restartsRising && format.includes("RestartCount") && env.FAKE_STATE_DIR) {
        // A crash loop: the count is higher at every read, by restartsStep (default 1).
        const counter = env.FAKE_STATE_DIR + "/restarts-" + service;
        const reads = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
        fs.writeFileSync(counter, String(reads + 1));
        values.RestartCount = String((reads + 1) * (container.restartsStep ?? 1));
      }
      if (container.restartsJump !== undefined && format.includes("RestartCount") && env.FAKE_STATE_DIR) {
        // Restarted restartsJump times after the first read, then stable (O-S2).
        const counter = env.FAKE_STATE_DIR + "/restarts-" + service;
        const reads = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
        fs.writeFileSync(counter, String(reads + 1));
        values.RestartCount = String((container.restarts ?? 0) + (reads === 0 ? 0 : container.restartsJump));
      }
      out(format.replace(/\\{\\{\\s*\\.([A-Za-z.]+)\\s*\\}\\}/g, (_match, field) => values[field] ?? "<no value>") + "\\n");
      exit(0);
    }
    out((json("FAKE_CONTAINER_IMAGES", {})[argv[argv.length - 1]] ?? "") + "\\n");
    exit(0);
    break;
  }
  case "info":
    if (env.FAKE_INFO_FAIL === "1") exit(1);
    out(env.FAKE_ROOTLESS === "1" ? "[name=seccomp,profile=builtin name=rootless]\\n" : "[name=seccomp,profile=builtin]\\n");
    exit(0);
    break;
}
process.stderr.write("fake docker: unsupported " + argv.join(" ") + "\\n");
exit(1);
`;

// Serves file:// release-manifest fixtures for the self-fetch tests; every
// other URL fails closed.
export const fakeCurlScript = [
  "#!/usr/bin/env bash",
  "set -Eeuo pipefail",
  'if [[ -n "${FAKE_CALL_LOG:-}" ]]; then printf "curl %s\\n" "$*" >> "$FAKE_CALL_LOG"; fi',
  'output=""; url=""',
  "while [[ $# -gt 0 ]]; do",
  '  case "$1" in',
  '    --output|-o) output="$2"; shift 2 ;;',
  "    --connect-timeout|--max-time) shift 2 ;;",
  "    --fail|--silent|--show-error|--location) shift ;;",
  "    -*) printf 'curl: option %s: is unknown\\n' \"$1\" >&2; exit 2 ;;",
  '    *) url="$1"; shift ;;',
  "  esac",
  "done",
  'if [[ "$url" == file://* && -f "${url#file://}" ]]; then cp -- "${url#file://}" "$output"; exit 0; fi',
  "exit 22",
  "",
].join("\n");

export const fakeCosignScript = [
  "#!/usr/bin/env bash",
  'if [[ "${1:-}" == "version" ]]; then [[ "${FAKE_COSIGN_UNUSABLE:-1}" == "0" ]] || exit 1; exit 0; fi',
  'if [[ "${1:-}" == "verify" || "${1:-}" == "verify-blob" ]]; then exit "${FAKE_COSIGN_VERIFY_EXIT:-0}"; fi',
  "exit 1",
  "",
].join("\n");

/** A fake bin whose docker is run through a wrapper, so `--env-file <path>` reaches the fake as an argument, as it reaches real docker. */
export function makePasteBin() {
  const binDir = mkdtempSync(join(tmpdir(), "orbit-install-pastebin-"));
  writeFileSync(join(binDir, "docker.cjs"), fakeDockerScript);
  writeFileSync(join(binDir, "docker"), `#!/usr/bin/env bash\nexec node "${join(binDir, "docker.cjs")}" -- "$@"\n`);
  chmodSync(join(binDir, "docker"), 0o755);
  return binDir;
}

export function makeFakeBin() {
  const binDir = mkdtempSync(join(tmpdir(), "orbit-install-fakebin-"));
  for (const [name, source] of [
    ["docker", fakeDockerScript],
    ["curl", fakeCurlScript],
    ["cosign", fakeCosignScript],
  ]) {
    writeFileSync(join(binDir, name), source);
    chmodSync(join(binDir, name), 0o755);
  }
  // Pass-through shims so a test can fail a restore copy or watch which probes are bounded (audit Lows O-R4, b2 O-R2).
  const shims = {
    cp: `#!/bin/sh
# FAKE_CP_FAIL_RESTORE=1: a copy whose source is inside an originals copy (the rollback's restore) fails.
if [ "\${FAKE_CP_FAIL_RESTORE:-}" = 1 ]; then
  after=0
  for a in "$@"; do
    if [ "$after" = 1 ]; then case "$a" in */originals/*) exit 1 ;; esac; break; fi
    [ "$a" = "--" ] && after=1
  done
fi
# #1987: FAKE_FILE_CALLS=1 logs every copy to the call log; FAKE_CP_FAIL_ROLLBACK=1 fails a copy out of an update's files copy.
if [ "\${FAKE_FILE_CALLS:-}" = 1 ] && [ -n "\${FAKE_CALL_LOG:-}" ]; then printf 'cp %s\\n' "$*" >> "$FAKE_CALL_LOG"; fi
if [ "\${FAKE_CP_FAIL_ROLLBACK:-}" = 1 ]; then
  for a in "$@"; do
    case "$a" in *orbit-install-backups/*/files/* | *orbit-install-backups/*/files) exit 1 ;; esac
  done
fi
exec /usr/bin/cp "$@"
`,
    mv: `#!/bin/sh
# #1988: FAKE_MV_HANG_RECORD_WRITE=<n> stops the run just before its n-th move onto an update record (counted in FAKE_STATE_DIR),
# writing hung-record-write there, until a signal kills it (its sleep, which lets the move go on, or the run).
if [ -n "\${FAKE_MV_HANG_RECORD_WRITE:-}" ] && [ -n "\${FAKE_STATE_DIR:-}" ]; then
  last=""
  for a in "$@"; do last="$a"; done
  case "$last" in
    update-record | */update-record)
      n=$(cat "$FAKE_STATE_DIR/record-writes" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_STATE_DIR/record-writes"
      if [ "$n" = "$FAKE_MV_HANG_RECORD_WRITE" ]; then echo "$$" > "$FAKE_STATE_DIR/hung-record-write"; sleep infinity; fi ;;
  esac
fi
# #2028: FAKE_MV_HANG_RECORD_STEP=<step> stops the run just after the move that writes a forward record (state=forward)
# holding step=<step> (the move done), writing hung-record-step (the hang's pid) to FAKE_STATE_DIR, until a signal kills it:
# a kill point at the start of that step of the forward run.
if [ -n "\${FAKE_MV_HANG_RECORD_STEP:-}" ] && [ -n "\${FAKE_STATE_DIR:-}" ]; then
  last=""; prev=""
  for a in "$@"; do prev="$last"; last="$a"; done
  case "$last" in
    update-record | */update-record)
      if grep -qx "state=forward" "$prev" 2>/dev/null && grep -qx "step=\${FAKE_MV_HANG_RECORD_STEP}" "$prev" 2>/dev/null; then
        /usr/bin/mv "$@" || exit 1
        echo "$$" > "$FAKE_STATE_DIR/hung-record-step"
        exec sleep infinity </dev/null >/dev/null 2>&1
      fi ;;
  esac
fi
# FAKE_MV_LOG (#1985): just before a move onto an update record, one JSON line: the temporary file and its mode and content, and what the record holds at that moment.
if [ -n "\${FAKE_MV_LOG:-}" ]; then
  last=""; prev=""
  for a in "$@"; do prev="$last"; last="$a"; done
  case "$last" in
    update-record | */update-record)
      node -e 'const fs=require("node:fs"),path=require("node:path");const [src,dest]=process.argv.slice(1);const read=(p)=>{try{return fs.readFileSync(p,"utf8")}catch{return null}};const mode=(p)=>{try{return (fs.lstatSync(p).mode&0o777).toString(8)}catch{return null}};fs.appendFileSync(process.env.FAKE_MV_LOG,JSON.stringify({src:path.resolve(src),dest:path.resolve(dest),srcContent:read(src),srcMode:mode(src),destBefore:read(dest),destBeforeMode:mode(dest)})+"\\n");' "$prev" "$last" ;;
  esac
fi
# #1987: FAKE_MV_FAIL_RECORD_STEP=<step> fails the move that would write a record holding step=<step>.
if [ -n "\${FAKE_MV_FAIL_RECORD_STEP:-}" ]; then
  last=""; prev=""
  for a in "$@"; do prev="$last"; last="$a"; done
  case "$last" in
    update-record | */update-record) if grep -qx "step=\${FAKE_MV_FAIL_RECORD_STEP}" "$prev" 2>/dev/null; then exit 1; fi ;;
  esac
fi
# #2050: FAKE_MV_FAIL_RECORD_STATE=<state> fails the move that would write a record holding state=<state>.
if [ -n "\${FAKE_MV_FAIL_RECORD_STATE:-}" ]; then
  last=""; prev=""
  for a in "$@"; do prev="$last"; last="$a"; done
  case "$last" in
    update-record | */update-record)
      if grep -qx "state=\${FAKE_MV_FAIL_RECORD_STATE}" "$prev" 2>/dev/null; then
        # #1990: FAKE_MV_FAIL_RECORD_SKIP=<n> lets the first n such moves through (counted in $FAKE_MV_LOG.skip).
        seen=0; [ ! -f "\${FAKE_MV_LOG}.skip" ] || seen="$(cat "\${FAKE_MV_LOG}.skip")"
        seen=$((seen + 1)); echo "$seen" > "\${FAKE_MV_LOG}.skip"
        [ "$seen" -le "\${FAKE_MV_FAIL_RECORD_SKIP:-0}" ] || exit 1
      fi ;;
  esac
fi
# #1987 (decision C): FAKE_MV_FAIL_ADDED=1 fails a move into the backup's update-added folder (a path the update added, moved aside).
if [ "\${FAKE_MV_FAIL_ADDED:-}" = 1 ]; then
  for a in "$@"; do
    case "$a" in */update-added | */update-added/* | update-added/*) exit 1 ;; esac
  done
fi
# #1987: FAKE_MV_FAIL_SECRETS_SWITCH=1 fails the move of the staged .orbit-secrets copy into place.
if [ "\${FAKE_MV_FAIL_SECRETS_SWITCH:-}" = 1 ]; then
  for a in "$@"; do
    case "$a" in .orbit-secrets.orbit-rollback.* | */.orbit-secrets.orbit-rollback.*) exit 1 ;; esac
  done
fi
# #1987: FAKE_FILE_CALLS=1 logs every move to the call log. For a move of a staged rollback copy (a name holding
# ".orbit-rollback."): FAKE_LOCK_LOG gets one JSON line with the lock file (FAKE_LOCK_PATH) as it stands;
# FAKE_LOCK_SWAP=1 rewrites the lock as another run's before the first such move; FAKE_MV_FAIL_SWITCH_AT=<n> fails the n-th.
if [ -n "\${FAKE_FILE_CALLS:-}\${FAKE_LOCK_LOG:-}\${FAKE_LOCK_SWAP:-}\${FAKE_MV_FAIL_SWITCH_AT:-}" ]; then
  node -e 'const fs=require("node:fs");const e=process.env;const args=process.argv.slice(1);if(e.FAKE_FILE_CALLS==="1"&&e.FAKE_CALL_LOG)fs.appendFileSync(e.FAKE_CALL_LOG,"mv "+args.join(" ")+"\\n");if(!args.some((a)=>a.includes(".orbit-rollback.")))process.exit(0);const state=(n)=>(e.FAKE_STATE_DIR||"/nonexistent")+"/"+n;if(e.FAKE_LOCK_SWAP==="1"&&e.FAKE_LOCK_PATH&&!fs.existsSync(state("lock-swapped"))){fs.writeFileSync(state("lock-swapped"),"");fs.writeFileSync(e.FAKE_LOCK_PATH,"1:someone-else\\n");}if(e.FAKE_LOCK_LOG){let lock=null,mode=null;try{lock=fs.readFileSync(e.FAKE_LOCK_PATH,"utf8");mode=(fs.lstatSync(e.FAKE_LOCK_PATH).mode&0o777).toString(8)}catch{}fs.appendFileSync(e.FAKE_LOCK_LOG,JSON.stringify({args,lock,mode})+"\\n");}if(e.FAKE_MV_FAIL_SWITCH_AT){const f=state("switch-count");const n=(fs.existsSync(f)?Number(fs.readFileSync(f,"utf8")):0)+1;fs.writeFileSync(f,String(n));if(n===Number(e.FAKE_MV_FAIL_SWITCH_AT))process.exit(1);}' -- "$@" || exit 1
fi
# #1988 ruling T: FAKE_MV_FAIL_GUARD=1 fails a move onto or into the rollback's "do not start" guard folder (it cannot be made).
if [ "\${FAKE_MV_FAIL_GUARD:-}" = 1 ]; then
  for a in "$@"; do
    case "$a" in .orbit-install-staging.rollback | */.orbit-install-staging.rollback | .orbit-install-staging.rollback/* | */.orbit-install-staging.rollback/*) exit 1 ;; esac
  done
fi
# #1988 ruling S: FAKE_MV_HANG_AFTER_SWITCH=<name>: once a staged rollback copy has been moved onto <name> (the move done),
# hung-switch (holding the hang's pid) is written to the state directory and the move hangs, so a test can kill the run between
# that switch and the next step. The hang lets go of the run's output: a held step runs it in its own process group (timeout),
# which a kill of the run's group does not reach, and the test reads the run's end from its output closing.
if [ -n "\${FAKE_MV_HANG_AFTER_SWITCH:-}" ]; then
  for a in "$@"; do
    case "$a" in "$FAKE_MV_HANG_AFTER_SWITCH.orbit-rollback."* | */"$FAKE_MV_HANG_AFTER_SWITCH.orbit-rollback."*)
      /usr/bin/mv "$@" || exit 1
      echo "$$" > "\${FAKE_STATE_DIR:-/nonexistent}/hung-switch"
      exec sleep infinity </dev/null >/dev/null 2>&1 ;;
    esac
  done
fi
exec /usr/bin/mv "$@"
`,
    // #1987: FAKE_LN_FAIL_LOCK=1: a hard link onto .orbit-engine.lock fails for a reason other than an existing
    // lock (as on a folder that does not allow hard links), with no lock left behind.
    ln: `#!/bin/sh
if [ "\${FAKE_LN_FAIL_LOCK:-}" = 1 ]; then
  for a in "$@"; do
    case "$a" in .orbit-engine.lock | */.orbit-engine.lock) printf "ln: failed to create hard link '%s': Operation not permitted\\n" "$a" >&2; exit 1 ;; esac
  done
fi
exec /usr/bin/ln "$@"
`,
    // #1988 ruling S: a head of an update record (last argument ending in update-record). FAKE_HEAD_HANG_RECORD=<n> holds
    // the n-th such read (counted in FAKE_STATE_DIR) until FAKE_STATE_DIR/release-head exists (test-wait.sh; the test's limit bounds it), having
    // written hung-head (its pid) there, so a test can change the record between a run's earlier reads and this one.
    // FAKE_HEAD_HOLD_LOCK=1: the run's first head of the deploy lock (.orbit-engine.lock) reads the lock, writes
    // hung-lock-read (its pid) in FAKE_STATE_DIR and holds what it read until release-lock-read exists there (test-wait.sh;
    // the test's limit bounds it), so a test can change the lock between the run's read of its owner line and what it does next.
    head: `#!/bin/sh
last=""
for a in "$@"; do last="$a"; done
if [ "\${FAKE_HEAD_HOLD_LOCK:-}" = 1 ] && [ -n "\${FAKE_STATE_DIR:-}" ] && [ ! -e "$FAKE_STATE_DIR/lock-read" ]; then
  case "$last" in
    .orbit-engine.lock | */.orbit-engine.lock)
      /usr/bin/head "$@" > "$FAKE_STATE_DIR/lock-read"; status=$?
      echo "$$" > "$FAKE_STATE_DIR/hung-lock-read"
      . '${TEST_WAIT_SH}'
      wait_for_path "$FAKE_STATE_DIR/release-lock-read"
      cat "$FAKE_STATE_DIR/lock-read"
      exit "$status" ;;
  esac
fi
if [ -n "\${FAKE_HEAD_HANG_RECORD:-}" ] && [ -n "\${FAKE_STATE_DIR:-}" ]; then
  case "$last" in
    update-record | */update-record)
      n=$(cat "$FAKE_STATE_DIR/record-heads" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_STATE_DIR/record-heads"
      if [ "$n" = "$FAKE_HEAD_HANG_RECORD" ]; then
        echo "$$" > "$FAKE_STATE_DIR/hung-head"
        . '${TEST_WAIT_SH}'
        wait_for_path "$FAKE_STATE_DIR/release-head"
      fi ;;
  esac
fi
exec /usr/bin/head "$@"
`,
    // #1988 ruling T: FAKE_RM_GUARD_PARTIAL=1: removing the rollback's "do not start" guard folder fails part-way:
    // its README.txt goes, the folder stays, and rm exits 1.
    // #2050: FAKE_RM_RECORD_FAIL=1 makes removing a dated folder's update-record fail (rm exits 1, nothing removed).
    rm: `#!/bin/sh
if [ "\${FAKE_RM_RECORD_FAIL:-}" = 1 ]; then
  for a in "$@"; do
    case "$a" in */update-record | update-record)
      printf "rm: cannot remove '%s': Permission denied\\n" "$a" >&2
      exit 1 ;;
    esac
  done
fi
# #1990 (D2): FAKE_RM_STAGING_HOOK, a bash command run once, in the folder, right after an rm that removed a staging
# entry (not the guard; under its own name or the tombstone's, #2023) has finished: a staging entry that appears the moment the take-over's settle is done.
if [ -n "\${FAKE_RM_STAGING_HOOK:-}" ] && [ -n "\${FAKE_STATE_DIR:-}" ] && [ ! -e "$FAKE_STATE_DIR/rm-staging-hook-ran" ]; then
  for a in "$@"; do
    case "$a" in
      .orbit-install-staging.rollback | */.orbit-install-staging.rollback) ;;
      .orbit-install-staging* | */.orbit-install-staging* | .orbit-repair-discard.* | */.orbit-repair-discard.*)
        /usr/bin/rm "$@"; status=$?
        : > "$FAKE_STATE_DIR/rm-staging-hook-ran"
        bash -c "$FAKE_RM_STAGING_HOOK"
        exit $status ;;
    esac
  done
fi
if [ "\${FAKE_RM_GUARD_PARTIAL:-}" = 1 ]; then
  for a in "$@"; do
    case "$a" in .orbit-install-staging.rollback | */.orbit-install-staging.rollback)
      /usr/bin/rm -f -- "$a/README.txt"
      printf "rm: cannot remove '%s': Directory not empty\\n" "$a" >&2
      exit 1 ;;
    esac
  done
fi
exec /usr/bin/rm "$@"
`,
    // #1986: FAKE_FREE_BYTES makes the free space of any folder this installer asks about that many bytes (df and stat -f); unset, the real tools answer.
    // FAKE_FREE_LOG gets the folder each was asked about; FAKE_STAT_FS_FAIL=1 makes stat -f fail (so df answers);
    // FAKE_DF_DEVICE and FAKE_DF_MOUNT name df's device and mount point (spaces allowed).
    // FAKE_DF_AVAIL_KIB sets df's Avail column as written; FAKE_STAT_BLOCKS and FAKE_STAT_BSIZE set stat -f's %a and %S as written.
    df: `#!/bin/sh
if [ -z "\${FAKE_FREE_BYTES:-}" ]; then exec /usr/bin/df "$@"; fi
for last in "$@"; do :; done
if [ -n "\${FAKE_FREE_LOG:-}" ]; then printf 'df %s\\n' "$last" >> "$FAKE_FREE_LOG"; fi
unit=1024; output=""
for a in "$@"; do
  case "$a" in -B1|--block-size=1) unit=1 ;; -m) unit=1048576 ;; --output=*) output="$a" ;; esac
done
avail=$(( FAKE_FREE_BYTES / unit ))
if [ -n "\${FAKE_DF_AVAIL_KIB:-}" ]; then avail="$FAKE_DF_AVAIL_KIB"; fi
if [ -n "$output" ]; then printf 'Avail\\n%s\\n' "$avail"; exit 0; fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n%s 999999999 1 %s 1%% %s\\n' "\${FAKE_DF_DEVICE:-fake}" "$avail" "\${FAKE_DF_MOUNT:-/fake}"
`,
    stat: `#!/bin/sh
# #1988: FAKE_STAT_DEVICE=differ answers the device number (%d) of anything under rollback/original as 111 and of anything else as 222;
# FAKE_STAT_DEVICE=unreadable makes a %d query fail; unset, the real tool answers.
# FAKE_STAT_MARK=<name>: a stat of a path named <name> leaves FAKE_STATE_DIR/stat-seen (#2039: an event to wait on).
if [ -n "\${FAKE_STAT_MARK:-}" ] && [ -n "\${FAKE_STATE_DIR:-}" ]; then
  for marked in "$@"; do :; done
  case "$marked" in "$FAKE_STAT_MARK" | */"$FAKE_STAT_MARK") : > "$FAKE_STATE_DIR/stat-seen" ;; esac
fi
if [ -n "\${FAKE_STAT_DEVICE:-}" ]; then
  device=0; last=""
  for a in "$@"; do case "$a" in *%d*) device=1 ;; esac; last="$a"; done
  if [ "$device" = 1 ]; then
    if [ "$FAKE_STAT_DEVICE" = unreadable ]; then exit 1; fi
    case "$last" in */rollback/original | */rollback/original/* | rollback/original | rollback/original/*) echo 111 ;; *) echo 222 ;; esac
    exit 0
  fi
fi
if [ -z "\${FAKE_FREE_BYTES:-}" ]; then exec /usr/bin/stat "$@"; fi
filesystem=0; format=""; previous=""
for a in "$@"; do
  case "$a" in -f|--file-system) filesystem=1 ;; --format=*) format="\${a#--format=}" ;; esac
  if [ "$previous" = "-c" ]; then format="$a"; fi
  previous="$a"
done
if [ "$filesystem" = 0 ]; then exec /usr/bin/stat "$@"; fi
for last in "$@"; do :; done
if [ -n "\${FAKE_FREE_LOG:-}" ]; then printf 'stat %s\\n' "$last" >> "$FAKE_FREE_LOG"; fi
if [ "\${FAKE_STAT_FS_FAIL:-}" = 1 ]; then exit 1; fi
blocks=$(( FAKE_FREE_BYTES / 4096 )); bsize=4096
if [ -n "\${FAKE_STAT_BLOCKS:-}" ]; then blocks="$FAKE_STAT_BLOCKS"; fi
if [ -n "\${FAKE_STAT_BSIZE:-}" ]; then bsize="$FAKE_STAT_BSIZE"; fi
printf '%s\\n' "$format" | sed -e "s/%a/$blocks/g" -e "s/%f/$blocks/g" -e "s/%S/$bsize/g" -e "s/%s/$bsize/g" -e "s/%b/999999999/g"
`,
  };
  for (const [name, source] of Object.entries(shims)) {
    writeFileSync(join(binDir, name), source);
    chmodSync(join(binDir, name), 0o755);
  }
  // #2039 chunk 5: the shared timeout shim, no clock (scripts/test-support/timeout-shim.sh).
  installTimeoutShim(binDir);
  return binDir;
}

/**
 * #2039 chunk 5: the env entry that moves an installer run onto the clockless timeout shim, for a test that proves a
 * limit fires: a hang() then tells the shim, which ends it. Without it the shim hands each call to the real timeout.
 */
export function timeoutShimEnv() {
  return { ORBIT_TIMEOUT_SHIM_DIR: mkdtempSync(join(tmpdir(), "orbit-install-timeout-shim-")) };
}

export function makeTarget() {
  return mkdtempSync(join(tmpdir(), "orbit-install-target-"));
}

/**
 * A copy of an already-installed folder, for a test that needs it only as its
 * starting state (#1861): `cp -a` keeps modes, ownership, links and times, and
 * the copy gets a fresh target of its own, so tests never share state.
 */
export function copyInstalledFolder(template) {
  const targetDir = makeTarget();
  execFileSync("cp", ["-a", `${template}/.`, targetDir]);
  return targetDir;
}

/** A local-only pre-provisioned target (guarantee #6): the unattended install path. */
export function makePreprovisionedDeployment(targetDir, extraLines = []) {
  writeFileSync(
    join(targetDir, ".env-orbit"),
    ["APP_URL=https://orbit.preprovisioned-install.internal", "ORBIT_AUTH_OIDC=false", ...extraLines, ""].join("\n"),
    { mode: 0o600 },
  );
  mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"), "preprovisioned-oidc-secret", { mode: 0o600 });
}

export function targetEntries(targetDir) {
  return readdirSync(targetDir).sort();
}

export function stagingLeftovers(targetDir) {
  return readdirSync(targetDir).filter((name) => name.startsWith(".orbit-install-staging"));
}

export function readOptional(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

export function baseEnvironment(binDir, logDir) {
  return {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: process.env.HOME ?? tmpdir(),
    TERM: "xterm",
    ORBIT_REPOSITORY: repository,
    ORBIT_REGISTRY: registry,
    ORBIT_RELEASE_MANIFEST: releaseManifestPath,
    // No readiness time-out: install.sh's real 180 s applies; a test of the wait sets its own (#2079, owner 50a).
    ORBIT_INSTALLER_POLL_INTERVAL_SECONDS: "1",
    FAKE_DOCKER_REVISION: revision,
    FAKE_DOCKER_VERSION: "v1.2.0",
    // #1985: every update takes its backup, so the bundled scripts/backup.sh is the fake below by default.
    FAKE_ASSETS_ROOT: fakeBackupAssetsEnv("installed").FAKE_ASSETS_ROOT,
    FAKE_CALL_LOG: join(logDir, "calls.log"),
    FAKE_ENGINE_LOG: join(logDir, "engine.log"),
    FAKE_STATE_DIR: logDir,
    // Keep the installer's private rollback copies out of the real home.
    XDG_STATE_HOME: join(logDir, "state"),
  };
}

export function runInstall(targetDir, envOverrides = {}, args = []) {
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const result = failOnProcessDeadline(
    spawnSync("bash", [installScript, ...args], {
      cwd: targetDir,
      encoding: "utf8",
      env: { ...baseEnvironment(binDir, logDir), ...envOverrides },
      ...processGuard(),
    }),
    { label: "runInstall" },
  );
  return {
    ...result,
    logDir,
    calls: readOptional(join(logDir, "calls.log")),
    engineRuns: readOptional(join(logDir, "engine.log"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    // #1986: the measuring one-offs (update --measure) the fake docker recorded.
    measureOneOffs: readOptional(join(logDir, "measure-oneoff.jsonl"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    // #1779: the update readiness one-offs the fake docker recorded.
    oneOffs: readOptional(join(logDir, "readiness-oneoff.jsonl"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

/** Runs install.sh under `script`, so it has a controlling terminal, answering each prompt as it appears. */
export function runInstallOnTerminal(targetDir, envOverrides = {}, interactions = [], args = []) {
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  return new Promise((resolve, reject) => {
    const child = spawn("script", ["-qeE", "never", "-c", `bash ${installScript} ${args.join(" ")}`, "/dev/null"], {
      cwd: targetDir,
      env: { ...baseEnvironment(binDir, logDir), ...envOverrides },
    });
    let stdout = "";
    let stderr = "";
    let interactionIndex = 0;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const watchdog = ptyWatchdog({ label: "runInstallOnTerminal", kill: () => child.kill("SIGKILL") });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      watchdog.touch();
      // stdin stays open for the life of the child (docs/testing.md, "Local traps": pty tests).
      let interaction = interactions[interactionIndex];
      while (interaction && stdout.includes(interaction.after)) {
        child.stdin.write(interaction.input);
        interactionIndex += 1;
        interaction = interactions[interactionIndex];
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      watchdog.touch();
    });
    child.on("error", reject);
    child.on("close", (status, signal) => {
      watchdog.stop();
      if (watchdog.reason) {
        reject(watchdog.error({ stdout, stderr }));
        return;
      }
      resolve({
        status,
        signal,
        stdout,
        stderr,
        logDir,
        calls: readOptional(join(logDir, "calls.log")),
        engineRuns: readOptional(join(logDir, "engine.log"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
        promptedInteractions: interactionIndex,
      });
    });
  });
}

export function eventLines(output) {
  return output.split("\n").filter((line) => line.startsWith("phase="));
}

/** The recognised volume an update attaches to: one orbit-db, one orbit-app on the deployment's own image. */
export function recognisedVolume(project, image = resolvedReference, dbId = "c".repeat(64), appId = "d".repeat(64)) {
  return {
    volume: `${project}_orbit-db-data`,
    ps: {
      [`volume=${project}_orbit-db-data`]: `${dbId}|${project}|orbit-db\n`,
      [`label=com.docker.compose.project=${project}`]: `${dbId}|${project}|orbit-db\n${appId}|${project}|orbit-app\n`,
    },
    images: { [appId]: image },
  };
}

export function realPath(path) {
  return execFileSync("realpath", [path], { encoding: "utf8" }).trim();
}

// ---------------------------------------------------------------------------
// #1985: the update's own backup. The deployment's scripts/backup.sh is, in
// these suites, a fake that logs how it was run and makes a bundle file; it
// reaches a folder as the image's bundled copy (the install writes it, and an
// update's apply run writes it again). The default for every suite
// (baseEnvironment, tag "installed"), since every update now runs it; a suite
// that wants another tag passes fakeBackupAssetsEnv(tag) as FAKE_ASSETS_ROOT.
// assetsRoot keeps this checkout's real script.
//
// Knobs (environment, read by the fake backup.sh):
//   FAKE_BACKUP_EXIT          exit status of a backup run (default 0); 75 reads as another run holding the lock
//   FAKE_BACKUP_STDERR        the one line a failed backup run prints on stderr
//   FAKE_BACKUP_VERIFY_EXIT   exit status of `--verify <file>` (default 0)
//   FAKE_BACKUP_VERIFY_STDERR the one line a failed check prints on stderr
//   FAKE_BACKUP_PRINTS_OUTSIDE=1       the "Orbit backup created:" line names a bundle outside the backup folder
//   FAKE_BACKUP_PRINTS_EXISTING=<name> the line names that file, already in the backup folder before the run
//   FAKE_BACKUP_LOG           where each run is logged, as JSON lines (default: backup.log in the state directory)
// Other opt-in knobs in the fakes above: FAKE_RECORD_TRACE=1 (the update record and
// files copy at every docker call, record-trace.jsonl), FAKE_MV_LOG (every move onto
// an update record), FAKE_ENGINE_MARKS=1 (a stdout line at the start of each engine
// run), FAKE_AUTO_PLAN_RESOLVES=update|install (what the engine's menu answers on a
// first run given --action auto --plan; unset, a canned fresh=0 outcome is an update, a plan run), FAKE_AUTO_PLAN_NO_PLAN=1
// (an engine that answers --action auto --plan with an update outcome that is not a plan), FAKE_COMPOSE_START_FAIL=1.
// #2001: the menu's first run is --choose (not --plan): FAKE_AUTO_PLAN_RESOLVES=update ends it at the choice, with FAKE_CHOOSE_OUTCOME as its
// outcome (else a plain update choice) and FAKE_CHOOSE_EXIT as its exit status; the plan run after it is the real engine.
// ---------------------------------------------------------------------------
/** The fake scripts/backup.sh; `tag` names the release whose copy it is, and every run logs it. */
export const fakeBackupScript = (tag) => String.raw`#!/usr/bin/env bash
# The fake scripts/backup.sh of the install suites (#1985): see install-test-support.mjs.
exec node - "$0" "$@" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const env = process.env;
const [script, ...args] = process.argv.slice(2);
const release = ${JSON.stringify(tag)};
${recordSnapshotSource}
const log = env.FAKE_BACKUP_LOG || env.FAKE_STATE_DIR + "/backup.log";
fs.appendFileSync(log, JSON.stringify({ argv: args, script, release, scriptMode: (fs.statSync(script).mode & 0o777).toString(8), backupDir: env.ORBIT_BACKUP_DIR ?? null, cwd: process.cwd(), records: recordSnapshot() }) + "\n");
if (env.FAKE_CALL_LOG) fs.appendFileSync(env.FAKE_CALL_LOG, "backup.sh " + args.join(" ") + "\n");
// #2028: the "leave Orbit stopped" setting each run was given, in a log of its own: backup-env.jsonl beside the call
// log (the run's log folder), so a run given its own FAKE_STATE_DIR (a killed run) still logs where its results are read.
if (env.FAKE_CALL_LOG) fs.appendFileSync(env.FAKE_CALL_LOG.replace(/[^/]*$/, "") + "backup-env.jsonl",JSON.stringify({ argv: args, keepStopped: env.ORBIT_BACKUP_KEEP_STOPPED ?? null }) + "\n");
if (args[0] === "--verify") {
  const code = Number(env.FAKE_BACKUP_VERIFY_EXIT || 0);
  if (code !== 0) {
    process.stderr.write((env.FAKE_BACKUP_VERIFY_STDERR || "backup.sh: the backup could not be verified: checksum mismatch in the fake bundle") + "\n");
    process.exit(code);
  }
  if (!args[1] || !fs.existsSync(args[1])) {
    process.stderr.write("backup.sh: no such backup: " + args[1] + "\n");
    process.exit(1);
  }
  process.stdout.write("Orbit backup verified: " + args[1] + "\n");
  process.exit(0);
}
// #1987: FAKE_BACKUP_DELAY_MS, a backup run that takes this long (hung-backup holds its pid; backup-finished is written when it ends).
if (env.FAKE_BACKUP_DELAY_MS && env.FAKE_STATE_DIR) {
  fs.writeFileSync(env.FAKE_STATE_DIR + "/hung-backup", String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(env.FAKE_BACKUP_DELAY_MS));
  fs.writeFileSync(env.FAKE_STATE_DIR + "/backup-finished", "");
}
const code = Number(env.FAKE_BACKUP_EXIT || 0);
if (code !== 0) {
  const refusal = "backup.sh: another backup or restore is running (pid 4242); wait for it to finish, then run the backup again.";
  process.stderr.write((env.FAKE_BACKUP_STDERR || (code === 75 ? refusal : "backup.sh: the backup failed: no space left on device")) + "\n");
  process.exit(code);
}
const dir = path.resolve(env.ORBIT_BACKUP_DIR || "backups");
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
let file = dir + "/orbit-" + stamp + ".tar";
// FAKE_BACKUP_PRINTS_OUTSIDE=1: the bundle is made, and named, outside the backup folder (a path install.sh may not trust).
if (env.FAKE_BACKUP_PRINTS_OUTSIDE === "1") file = path.resolve(dir, "..") + "/orbit-outside-" + stamp + ".tar";
// FAKE_BACKUP_PRINTS_EXISTING=<name>: no bundle is made; the line names a file already in the backup folder before the run.
if (env.FAKE_BACKUP_PRINTS_EXISTING) file = dir + "/" + env.FAKE_BACKUP_PRINTS_EXISTING;
else fs.writeFileSync(file, "fake Orbit backup bundle\n", { mode: 0o600 });
process.stdout.write("Stopping Orbit for the copy (fake)\n");
process.stdout.write("Orbit backup created: " + file + "\n");
process.stdout.write("Starting Orbit again (fake)\n");
JS
`;

// #1987 (note 74182, "What the shim needs"): the fake scripts/restore.sh an update's rollback runs from the
// put-back files. Each run is logged to restore.log in the state directory (FAKE_RESTORE_LOG elsewhere) as
// one JSON line: its arguments, the release tag, the folder it ran in, and ORBIT_NONINTERACTIVE_RESTORE,
// ORBIT_BACKUP_DIR, ORBIT_RESTORE_HEALTH_SECONDS and ORBIT_IMAGE; "restore.sh <args>" goes to the call log.
// Knobs: FAKE_RESTORE_EXIT (default 0); FAKE_RESTORE_LEAVES=marker|journal, what a failed run leaves
// (.orbit-restore-pending in the folder, or <ORBIT_BACKUP_DIR>/.orbit-restore/restore.journal);
// FAKE_RESTORE_JOURNAL, the text that journal holds (#2014; default "fake restore journal\n");
// FAKE_RESTORE_STDERR, its last stderr line; FAKE_RESTORE_DELAY_MS, a run that takes this long
// (hung-restore holds its pid, restore-finished is written when it ends).
export const fakeRestoreScript = (tag) => String.raw`#!/usr/bin/env bash
# The fake scripts/restore.sh of the install suites (#1987): see install-test-support.mjs.
exec node - "$0" "$@" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const env = process.env;
const [script, ...args] = process.argv.slice(2);
const release = ${JSON.stringify(tag)};
const log = env.FAKE_RESTORE_LOG || env.FAKE_STATE_DIR + "/restore.log";
const variables = Object.fromEntries(["ORBIT_NONINTERACTIVE_RESTORE", "ORBIT_BACKUP_DIR", "ORBIT_RESTORE_HEALTH_SECONDS", "ORBIT_IMAGE"].map((name) => [name, env[name] ?? null]));
// #1988 ruling T: the staging-named entries in the folder as the restore starts (the rollback's "do not start" guard).
let staging = [];
try { staging = fs.readdirSync(".").filter((name) => name.startsWith(".orbit-install-staging")).sort(); } catch {}
fs.appendFileSync(log, JSON.stringify({ argv: args, script, release, cwd: process.cwd(), ...variables, staging }) + "\n");
if (env.FAKE_CALL_LOG) fs.appendFileSync(env.FAKE_CALL_LOG, "restore.sh " + args.join(" ") + "\n");
if (env.FAKE_RESTORE_DELAY_MS && env.FAKE_STATE_DIR) {
  fs.writeFileSync(env.FAKE_STATE_DIR + "/hung-restore", String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(env.FAKE_RESTORE_DELAY_MS));
  fs.writeFileSync(env.FAKE_STATE_DIR + "/restore-finished", "");
}
const code = Number(env.FAKE_RESTORE_EXIT || 0);
if (code !== 0) {
  if (env.FAKE_RESTORE_LEAVES === "marker") fs.writeFileSync(".orbit-restore-pending", "fake restore in progress\n");
  if (env.FAKE_RESTORE_LEAVES === "journal") {
    const journal = path.resolve(env.ORBIT_BACKUP_DIR || "backups", ".orbit-restore");
    fs.mkdirSync(journal, { recursive: true });
    fs.writeFileSync(journal + "/restore.journal", env.FAKE_RESTORE_JOURNAL ?? "fake restore journal\n");
  }
  process.stderr.write("restore.sh: working (fake)\n" + (env.FAKE_RESTORE_STDERR || "restore.sh: the restore failed (fake)") + "\n");
  process.exit(code);
}
process.stdout.write("Orbit restored from " + args[args.length - 1] + " (fake)\n");
JS
`;

const backupAssetsRoots = new Map();
/** A copy of the bundled assets whose scripts/backup.sh and scripts/restore.sh are the fakes above, tagged `tag`: pass it as FAKE_ASSETS_ROOT. */
export function fakeBackupAssetsEnv(tag = "installed") {
  if (!backupAssetsRoots.has(tag)) {
    const root = mkdtempSync(join(tmpdir(), "orbit-install-assets-fakebackup-"));
    execFileSync("cp", ["-a", `${assetsRoot}/.`, root]);
    writeFileSync(join(root, "scripts", "backup.sh"), fakeBackupScript(tag));
    writeFileSync(join(root, "scripts", "restore.sh"), fakeRestoreScript(tag));
    backupAssetsRoots.set(tag, root);
  }
  return { FAKE_ASSETS_ROOT: backupAssetsRoots.get(tag) };
}

// ---------------------------------------------------------------------------
// #1455 (install.sh discards Docker's error when compose up fails) and
// #1456 (a failed fresh install leaves a folder the next install refuses).
//
// Written from the specification alone, before the fix. Chosen pattern for
// #1456: all-or-nothing install with rollback -- a fresh install that fails at
// any step after files are written puts the folder back the way it found it
// and removes the Docker objects it created (containers, then volumes by
// exact name). The "fresh" target here is the safe pre-provisioned bootstrap
// folder the rest of this file uses: its own files must survive byte for byte.
// ---------------------------------------------------------------------------

/** A bound on the Docker text the failure may carry (#1455): 2,000 characters. */
export const dockerErrorBound = 2000;
export const dockerReason = "no space left on device";
export const controlCharacters = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

export function terminalFailure(stdout) {
  return eventLines(stdout)
    .filter((line) => / state=failed /.test(line))
    .at(-1);
}

export function longestRun(text, character) {
  return Math.max(0, ...(text.match(new RegExp(`${character}+`, "gu")) ?? []).map((run) => run.length));
}

/** Every file and directory under `dir` with its mode, so "the way it found it" can be compared whole. */
export function treeSnapshot(dir) {
  const snapshot = {};
  const walk = (relative) => {
    for (const name of readdirSync(join(dir, relative)).sort()) {
      const path = join(relative, name);
      const stats = statSync(join(dir, path));
      if (stats.isDirectory()) {
        snapshot[`${path}/`] = (stats.mode & 0o777).toString(8);
        walk(path);
      } else {
        snapshot[path] = `${(stats.mode & 0o777).toString(8)}:${readFileSync(join(dir, path)).toString("base64")}`;
      }
    }
  };
  walk("");
  return snapshot;
}

export function volumeRemovals(calls) {
  return calls
    .split("\n")
    .filter((line) => line.startsWith("docker volume rm"))
    .flatMap((line) => line.split(" ").slice(3))
    .filter((word) => word !== "--" && !word.startsWith("-"))
    .sort();
}

export function volumesLeftBehind(stateDir) {
  return ["created-volume", "created-volumes"].flatMap((file) =>
    readOptional(join(stateDir, file))
      .split("\n")
      .filter(Boolean),
  );
}

/** A fresh pre-provisioned target, a state directory shared by every run on it, and another stack's volumes that must never be touched. */
export function recoveryFixture(folderName) {
  const targetDir = folderName ? join(makeTarget(), folderName) : makeTarget();
  if (folderName) mkdirSync(targetDir);
  makePreprovisionedDeployment(targetDir);
  const stateDir = mkdtempSync(join(tmpdir(), "orbit-install-state-"));
  const other = recognisedVolume("someone-else", `${imageRepository}@sha256:${"f".repeat(64)}`);
  const environment = {
    FAKE_STATE_DIR: stateDir,
    FAKE_UP_CREATES_ALL_VOLUMES: "1",
    FAKE_VOLUMES: `${other.volume}\nunrelated-volume`,
    FAKE_PS: JSON.stringify(other.ps),
    FAKE_CONTAINER_IMAGES: JSON.stringify(other.images),
  };
  return { targetDir, stateDir, environment, preexistingVolumes: [other.volume, "unrelated-volume"], before: treeSnapshot(targetDir) };
}

// ---------------------------------------------------------------------------
// Review follow-ups for #1456 / #1455 (docs/installer-guarantees.md #58-60,
// docs/engine-events.md "install.sh after the commit"). Interrupts, a vanished
// launcher, unsafe folder names, an engine that exits non-zero after
// committing, Docker's words on a failed pull, and where the rollback copy of
// the user's files lives. Readiness-timeout behaviour is deliberately not
// tested here (a design decision is pending).
// ---------------------------------------------------------------------------

export const wellFormedEvent = /^phase=[a-z-]+ component=[a-z-]+ state=[a-z-]+ reason=[a-z-]+ action=[a-z-]+ elapsed=[0-9]+s$/;
export const allThreeVolumes = ["orbit_orbit-clamav-data", "orbit_orbit-db-data", "orbit_orbit-documents-data"];

export function scratchDir(label) {
  return mkdtempSync(join(tmpdir(), `orbit-install-${label}-`));
}

/**
 * Runs install.sh in its own process group; once the fake docker has written
 * `marker` into its state directory, sends `signal` to the whole group (what a
 * terminal's Ctrl-C, a closing session or a service manager does).
 */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// #1987: `args` (default --plain) and `then`, a second signal sent `then.afterMs` after the first.
export function runInstallSignalled(targetDir, envOverrides, { signal, marker, settleMs = 0, args = ["--plain"], then = null }) {
  const binDir = makeFakeBin();
  const logDir = scratchDir("log");
  const stateDir = envOverrides.FAKE_STATE_DIR;
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installScript, ...args], {
      cwd: targetDir,
      env: { ...baseEnvironment(binDir, logDir), ...envOverrides },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killGroup = (name) => {
      try {
        process.kill(-child.pid, name);
      } catch {
        // already gone
      }
    };
    let stdout = "";
    let stderr = "";
    let sent = false;
    let stdoutAtSignal = "";
    const send = () => {
      if (sent || !existsSync(join(stateDir, marker))) return;
      sent = true;
      // settleMs: let output written before the marker reach us, then record what had been printed when the signal went out.
      // eslint-disable-next-line no-restricted-syntax -- settleMs is a real settle: the signal goes out a real moment after the marker so output written before it is counted (a measurement of what was printed)
      setTimeout(() => {
        stdoutAtSignal = stdout;
        killGroup(signal);
        // eslint-disable-next-line no-restricted-syntax -- #1987: the second signal goes a real moment after the first, so it lands while the run is already handling the first (the case under test), not with it
        if (then) setTimeout(() => killGroup(then.signal), then.afterMs);
      }, settleMs);
    };
    const watchdog = processWatchdog({ label: "runInstallSignalled", kill: () => killGroup("SIGKILL") });
    // #2100: the update's rollback prints nothing from `phase=rollback ... state=running` to its end -- file
    // switches, restore.sh, the containers, the held inspects, the previous build's gate -- and that took 14 s
    // quiet and over 20 s under load. Every one of those steps is a fake command, and each writes calls.log
    // (logDir) or its state files (stateDir), so a write there is the child working: it re-arms the idle deadline
    // as output does. A child stuck on one command writes nothing and is still killed on the idle deadline.
    const watcher = watch(stateDir, () => {
      watchdog.touch();
      send();
    });
    const callWatcher = watch(logDir, () => watchdog.touch());
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      watchdog.touch();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      watchdog.touch();
    });
    child.on("error", reject);
    child.on("close", (status, closedBy) => {
      watcher.close();
      callWatcher.close();
      watchdog.stop();
      // Is the hung fake docker still alive now that the installer has finished? (before the cleanup kill below)
      let hungPid = 0;
      try {
        hungPid = Number(readFileSync(join(stateDir, marker), "utf8"));
      } catch {
        // no marker written
      }
      const hungAlive = Number.isInteger(hungPid) && hungPid > 0 && pidAlive(hungPid);
      killGroup("SIGKILL");
      if (watchdog.reason) {
        reject(watchdog.error({ stdout, stderr }));
        return;
      }
      resolve({
        status,
        signal: closedBy,
        signalSent: sent,
        hungAlive,
        stdoutAtSignal,
        stdout,
        stderr,
        logDir,
        calls: readOptional(join(logDir, "calls.log")),
        engineRuns: readOptional(join(logDir, "engine.log"))
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      });
    });
    send();
  });
}

/**
 * Runs install.sh asynchronously (own process group, watchdog) and calls `onStderr(textSoFar)` on every stderr
 * chunk, so a test can act the moment a line appears (age a lock once the waiting line is printed) rather than
 * after a guessed delay. Resolves with status, stdout, stderr, logDir and calls.
 */
export function runInstallOnStderr(targetDir, envOverrides, { args = ["--plain"], onStderr }) {
  const binDir = makeFakeBin();
  const logDir = scratchDir("log");
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installScript, ...args], {
      cwd: targetDir,
      env: { ...baseEnvironment(binDir, logDir), ...envOverrides },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killGroup = (name) => {
      try {
        process.kill(-child.pid, name);
      } catch {
        // already gone
      }
    };
    let stdout = "";
    let stderr = "";
    const watchdog = processWatchdog({ label: "runInstallOnStderr", kill: () => killGroup("SIGKILL") });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      watchdog.touch();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      watchdog.touch();
      onStderr(stderr);
    });
    child.on("error", reject);
    child.on("close", (status) => {
      watchdog.stop();
      killGroup("SIGKILL");
      if (watchdog.reason) {
        reject(watchdog.error({ stdout, stderr }));
        return;
      }
      resolve({ status, stdout, stderr, logDir, calls: readOptional(join(logDir, "calls.log")) });
    });
  });
}

/** Runs install.sh with its stdout and/or stderr read end closed early, as a launcher that went away does. */
export function runInstallWithClosedPipes(targetDir, envOverrides, closed) {
  const binDir = makeFakeBin();
  const logDir = scratchDir("log");
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installScript, "--plain"], {
      cwd: targetDir,
      env: { ...baseEnvironment(binDir, logDir), ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const watchdog = processWatchdog({ label: "runInstallWithClosedPipes", kill: () => child.kill("SIGKILL") });
    let gone = false;
    const goAway = () => {
      if (gone) return;
      gone = true;
      if (closed === "both") child.stdout.destroy();
      child.stderr.destroy();
    };
    child.stdout.on("data", () => {
      watchdog.touch();
      goAway();
    });
    child.stderr.on("data", () => watchdog.touch());
    if (closed === "stderr") goAway();
    child.on("error", reject);
    child.on("close", (status, signal) => {
      watchdog.stop();
      if (watchdog.reason) {
        reject(watchdog.error());
        return;
      }
      resolve({ status, signal, calls: readOptional(join(logDir, "calls.log")) });
    });
  });
}

/** A recovery fixture whose home, state and temp directories are scratch directories, so the rollback copy can be found. */
export function privateStateFixture(options = {}) {
  // A string names the target folder, as recoveryFixture's argument does.
  const { xdg = true, folderName } = typeof options === "string" ? { folderName: options } : options;
  const fixture = recoveryFixture(folderName);
  const home = scratchDir("home");
  const tmp = scratchDir("tmp");
  const xdgHome = xdg ? scratchDir("xdg") : undefined;
  const stateRoot = join(xdgHome ?? join(home, ".local", "state"), "orbit");
  return {
    ...fixture,
    home,
    tmp,
    stateRoot,
    environment: {
      ...fixture.environment,
      HOME: home,
      TMPDIR: tmp,
      // undefined drops the base environment's XDG_STATE_HOME from the child.
      XDG_STATE_HOME: xdgHome,
      FAKE_SNAPSHOT_ROOTS: JSON.stringify({ tmp, xdg: stateRoot }),
    },
  };
}

export function filesNamed(root, names) {
  const found = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      if (names.includes(entry)) found.push(path);
      if (statSync(path).isDirectory()) walk(path);
    }
  };
  walk(root);
  return found;
}

// ---------------------------------------------------------------------------
// #1485: the `Docker said:` excerpt carries Docker's error, not Compose's
// progress stream, and is at most 500 characters (the launcher's failure
// screen wraps the last six stderr lines, so a long excerpt pushes its menu
// off the bottom). Written from the specification alone, before the fix.
// ---------------------------------------------------------------------------

export const dockerSaidPrefix = "Orbit installer: Docker said: ";
export const dockerExcerptBound = 500;
export const addressInUse =
  "Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint orbit (abc123): failed to bind host port 0.0.0.0:3000/tcp: address already in use";

/** The text after `Docker said: ` on stderr, and how many such lines there were. */
export function dockerSaid(stderr) {
  const lines = stderr.split("\n").filter((line) => line.startsWith(dockerSaidPrefix));
  return { count: lines.length, excerpt: (lines[0] ?? "").slice(dockerSaidPrefix.length) };
}

export function composeProgress() {
  const lines = [];
  for (const name of ["orbit_default", "orbit_net-a", "orbit_net-b"]) lines.push(` Network ${name}  Creating`, ` Network ${name}  Created`);
  for (const name of ["orbit-db-data", "orbit-clamav-data", "orbit-documents-data", "orbit-ollama-data"]) lines.push(` Volume ${name}  Creating`, ` Volume ${name}  Created`);
  for (const name of ["orbit-postgres", "orbit-clamav", "orbit-ollama", "orbit-mailpit", "orbit-worker"]) {
    lines.push(` Container ${name}  Creating`, ` Container ${name}  Created`, ` Container ${name}  Starting`, ` Container ${name}  Started`);
    lines.push(` Container ${name}  Waiting`, ` Container ${name}  Healthy`);
  }
  lines.push(" Image orbit/app:latest  Pulling", " Image orbit/app:latest  Pulled", " Container orbit  Starting");
  return lines;
}

// ---------------------------------------------------------------------------
// #1456 decision (2026-10-17, note 40388): what a failed readiness wait does.
// Only a FAILURE (container not running at the deadline) rolls a fresh install
// back; a service still starting is left in place (`repair`); an optional
// service never fails the install (`state=waiting reason=optional-status
// action=continue`, a completion line each); a failed model download is a
// `continue` too, and runs through the `orbit-ollama-model-pull` service
// (#1474). Container facts come from single `docker inspect --format` fields;
// logs are never requested (the app log carries the claim code).
// ---------------------------------------------------------------------------

export const logSentinel = "SECRET-LOG-LINE";
export const freeSpaceLine = /free space|space free|available|free:/i;

export function componentEvents(stdout, component) {
  return eventLines(stdout).filter((line) => line.startsWith(`phase=`) && line.includes(` component=${component} `));
}

export function expectNoLogsRequested(result) {
  const output = `${result.stdout}\n${result.stderr}`;
  expect(output).not.toContain(logSentinel);
  for (const line of result.calls.split("\n")) {
    expect(line).not.toMatch(/^docker logs\b/u);
    expect(line).not.toMatch(/ logs( |$)/u);
    if (line.startsWith("docker inspect ")) {
      expect(line).toMatch(/ (--format|-f)[ =]/u);
      expect(line).not.toMatch(/\.Config\.Env|\.Args|\.Config(?!\.)/u);
    }
  }
}

// ---------------------------------------------------------------------------
// Round-2 review findings on #1456 (rollback and readiness).
// ---------------------------------------------------------------------------

/** Recovery commands printed on stderr, each with the prose before it (which may say where to run it). */
export function recoveryCommands(stderr) {
  const lines = stderr.split("\n");
  const commands = [];
  lines.forEach((line, index) => {
    const match = /((?:cd\s.*?&&\s*)?docker (?:compose|volume rm)\b.*|cp -a\b.*|rm -rf\b.*)$/u.exec(line);
    if (!match) return;
    // A line holding only the command is taken whole: its quoted folder may itself contain a backquote.
    // Inside a sentence, the command ends before a following sentence ("… ps. If it is not ready …") or a closing backquote.
    const command =
      match.index === 0
        ? match[1].trimEnd()
        : match[1].replace(/^`+/u, "").split(/`|\.\s+[A-Z]/u)[0].replace(/[.\s]+$/u, "");
    commands.push({ command, context: `${lines[index - 1] ?? ""}\n${line.slice(0, match.index)}` });
  });
  return commands;
}

export function containersLeft(stateDir) {
  return readOptional(join(stateDir, "containers"))
    .split("\n")
    .filter(Boolean);
}

/**
 * What the engine's profile wizard saves for the local-model ("ai") deployment: the COMPOSE_PROFILES /
 * TIKA_URL / OLLAMA_MODEL triple together, as .env-orbit.example lays them out. The keys are already there,
 * empty, so each line is replaced in place (the configuration preflight refuses a repeated key); a model on
 * its own is a triple no real plan accepts (src/lib/deployment-profile.ts).
 */
export function appendLocalModelProfile(targetDir, model = "llama3.2:1b") {
  const environmentFile = join(targetDir, ".env-orbit");
  const wanted = { COMPOSE_PROFILES: "ai", TIKA_URL: "", OLLAMA_MODEL: model };
  const seen = new Set();
  const lines = readFileSync(environmentFile, "utf8")
    .split("\n")
    .map((line) => {
      const key = Object.keys(wanted).find((name) => line.startsWith(`${name}=`));
      if (key === undefined || seen.has(key)) return line;
      seen.add(key);
      return `${key}=${wanted[key]}`;
    });
  const missing = Object.keys(wanted).filter((name) => !seen.has(name));
  const body = lines.join("\n");
  writeFileSync(environmentFile, `${body}${body.endsWith("\n") || missing.length === 0 ? "" : "\n"}${missing.map((name) => `${name}=${wanted[name]}\n`).join("")}`);
}

export function modelUpdateFixture() {
  // As the model-download tests above: install first, then ask for the download on an update.
  const fixture = recoveryFixture();
  expect(runInstall(fixture.targetDir, fixture.environment).status).toBe(0);
  appendLocalModelProfile(fixture.targetDir);
  const own = recognisedVolume("orbit");
  const stateDir = scratchDir("state");
  return {
    ...fixture,
    stateDir,
    environment: {
      FAKE_STATE_DIR: stateDir,
      FAKE_VOLUMES: own.volume,
      FAKE_PS: JSON.stringify(own.ps),
      FAKE_CONTAINER_IMAGES: JSON.stringify(own.images),
      FAKE_ENGINE_EXIT: "0",
      FAKE_ENGINE_OUTCOME: "status=ok\nfresh=0\nprofile=ai\nmodel-pull=1\ndatabase-volume=\n",
    },
  };
}

// ---------------------------------------------------------------------------
// v0.3 acceptance findings on the rollback (O-R1, O-F6, O-S2, O-S1, O-R4,
// O-S4, O-F1, L-Q4). Written from the specification, before the fix.
// ---------------------------------------------------------------------------

/** Every directory called `name` anywhere under `root`. */
export function directoriesNamed(root, name) {
  return filesNamed(root, [name]).filter((path) => statSync(path).isDirectory());
}

/** The `install-rollback.*` entries directly under a state root. */
export function rollbackEntries(stateRoot) {
  return existsSync(stateRoot) ? readdirSync(stateRoot).filter((name) => name.startsWith("install-rollback.")) : [];
}

/** A HOME that does not exist and cannot be created, with XDG_STATE_HOME unset. */
export function unwritableHome() {
  const parent = scratchDir("nohome");
  chmodSync(parent, 0o500);
  return { HOME: join(parent, "missing"), XDG_STATE_HOME: undefined };
}

// Redesign r2 helpers. The engine journals the names it may write
// (`<outcome dir>/written`); the rollback removes what the journal names and
// moves anything else new aside, so a file the person saved while the engine
// ran is never deleted.
export const personNotes = "notes the person saved while the engine ran\n";

/** "Folder put back": as found (`before`, pre-provisioned) or empty (`before` undefined), apart from orbit-install-backups/ (redesign r5), and the terminal event advises retry. */
export function expectFolderPutBack(result, targetDir, before) {
  if (before === undefined) expect(targetEntries(targetDir).filter((name) => name !== backupsName)).toEqual([]);
  else expect(ownTree(targetDir)).toEqual(before);
  expect(terminalFailure(result.stdout)).toMatch(/ action=retry /u);
}

// "Moved aside" (redesign r5): kept unchanged under <folder>/orbit-install-backups/<stamp>/moved/, and the output says so and where. Returns the kept path.
export function expectMovedAside(result, targetDir, name, content, { rollbackLine = true } = {}) {
  const kept = filesNamed(backupsDir(targetDir), [name]);
  expect(kept).toHaveLength(1);
  expect(kept[0]).toMatch(new RegExp(`/orbit-install-backups/\\d{8}T\\d{6}Z(-[2-9])?/moved/${name.replace(/[.]/gu, "\\.")}$`, "u"));
  expect(readFileSync(kept[0], "utf8")).toBe(content);
  expect(result.stderr).toContain("moved, not deleted");
  expect(result.stderr).toContain(dirname(kept[0]));
  expect(result.stderr).not.toContain("Delete that directory");
  if (rollbackLine) {
    const lines = result.stderr.split("\n").filter((line) => line.includes("rolled back"));
    expect(lines.join("\n")).toContain("apart from the files moved out");
  }
  return kept[0];
}

// Redesign r1: an empty folder. The real engine cannot commit an unattended
// install into an empty folder (it needs answers), so the commit is staged by
// the canned engine: FAKE_ENGINE_LEAVES writes the tree a real engine committed
// (from one real install of a pre-provisioned folder), then a fresh `ok`
// outcome is written.
let committedLeaves;
let committedJournal;
export function emptyFolderCommit() {
  if (!committedLeaves) {
    const source = makeTarget();
    makePreprovisionedDeployment(source);
    expect(runInstall(source).status).toBe(0);
    const leaves = {};
    const walk = (relative) => {
      for (const name of readdirSync(join(source, relative)).sort()) {
        const path = relative ? `${relative}/${name}` : name;
        const stats = lstatSync(join(source, path));
        const mode = stats.mode & 0o777;
        if (stats.isSymbolicLink()) {
          leaves[path] = { symlink: readlinkSync(join(source, path)) };
        } else if (stats.isDirectory()) {
          leaves[`${path}/`] = { mode };
          walk(path);
        } else {
          leaves[path] = { base64: readFileSync(join(source, path)).toString("base64"), mode };
        }
      }
    };
    walk("");
    committedLeaves = `@${join(scratchDir("committed-tree"), "leaves.json")}`;
    writeFileSync(committedLeaves.slice(1), JSON.stringify(leaves));
    // The current engine journals every file it may write, by full relative
    // path, before it touches the folder; .orbit-secrets/ is claimed whole.
    committedJournal = [
      ...Object.keys(leaves).filter((path) => !path.endsWith("/") && !path.startsWith(".orbit-secrets/")),
      ".orbit-secrets/",
    ].join("\n");
  }
  return {
    FAKE_ENGINE_WRITTEN: committedJournal,
    FAKE_ENGINE_EXIT: "0",
    FAKE_ENGINE_OUTCOME: "status=ok\nfresh=1\nprofile=standard\nmodel-pull=0\ndatabase-volume=\n",
    FAKE_ENGINE_LEAVES: committedLeaves,
  };
}

// ---------------------------------------------------------------------------
// Redesign r2: the rollback removes only what the engine's journal names, and
// moves anything else new aside, so a file the person saved while the engine
// was still running is kept (T1-T5, T7-T10; T6 replaced r1's half-commit test
// above). Written from the specification alone, before the fix.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Redesign r3 (U1-U7): the rollback states its rule for .env-orbit and
// .orbit-secrets; with no journal and a failed `down` the folder is left as
// committed; a person's file is never listed for deletion; the engine's own
// scratch names are cleared; a missing journal is named. Written from the
// specification alone, before the fix.
// ---------------------------------------------------------------------------

/**
 * The canned committed engine's journal. Redesign r5 (section 2): full relative paths, a directory the engine owns whole
 * with a trailing slash; it claims every file committedCanned leaves (section 9 lists the first four; scripts/installer-ui.sh
 * is left too, as guarantee #5 needs it, so it is claimed too).
 */
export const engineWritten = [".env-orbit", ".orbit-secrets/", "docker-compose.yml", "scripts/orbit-ops.sh", "scripts/installer-ui.sh"].join("\n");

/**
 * The committed canned engine: an `ok` fresh outcome, its journal unless `journal` is false, and docker-compose.yml and
 * scripts/orbit-ops.sh left in the folder. A commit always carries the .env-orbit and installer UI helper the installer
 * reads next (guarantee #5), so those, and docker-compose.yml, are taken from the real engine's committed tree.
 */
export function committedCanned({ journal = true } = {}) {
  const realTree = JSON.parse(readFileSync(emptyFolderCommit().FAKE_ENGINE_LEAVES.slice(1), "utf8"));
  return {
    FAKE_ENGINE_EXIT: "0",
    FAKE_ENGINE_OUTCOME: "status=ok\nfresh=1\nprofile=standard\nmodel-pull=0\ndatabase-volume=\n",
    ...(journal ? { FAKE_ENGINE_WRITTEN: engineWritten } : {}),
    FAKE_ENGINE_LEAVES: JSON.stringify({
      ".env-orbit": realTree[".env-orbit"],
      "docker-compose.yml": realTree["docker-compose.yml"],
      "scripts/installer-ui.sh": realTree["scripts/installer-ui.sh"],
      "scripts/orbit-ops.sh": "#!/bin/sh\n",
    }),
  };
}

// ---------------------------------------------------------------------------
// Redesign r5 (.agents/reviews/v0.3.1-mr1074/redesign-r5.md, #1456): no state
// between runs. The start record (originals/), the files moved aside (moved/)
// and, when the containers could not be stopped, the files the engine wrote
// (engine/) live in <folder>/orbit-install-backups/<stamp>/; nothing is
// written under HOME, XDG_STATE_HOME or TMPDIR, and nothing is ever deleted
// that the engine's journal does not claim. B1-B26 (section 9), written from
// the design alone, before the fix.
// ---------------------------------------------------------------------------

export const backupsName = "orbit-install-backups";
/** "Stamp": the run's UTC start time to the second, `-2`..`-9` appended on a collision. */
export const stampPattern = /^\d{8}T\d{6}Z(-[2-9])?$/u;
export const recoveryPrefix = "recovery-command: ";
/**
 * The one command after a failed `down` (sections 5 and 13.1): run from the dated folder's engine/, then this attempt's
 * volumes by exact name on the same line (absent when the attempt created none, or the listing failed).
 */
export const r5DownCommand =
  /^cd \S.*\/orbit-install-backups\/\d{8}T\d{6}Z(-[2-9])?\/engine && docker compose --project-name \S+ --env-file \.env-orbit down --remove-orphans( && docker volume rm -- \S+( \S+)*)?$/u;
export const volumesPart = " && docker volume rm -- ";
/** The stderr line after a down-failed command that names no volume (section 13.1). */
export const noVolumesLine = "If the next install names a volume this install left, remove that volume by the name it prints.";
/** Closing lines (section 13.2): a planned failure, and an interrupt or unplanned exit. */
export const failClosing = "Fix the cause, then install again.";
export const interruptClosing = "You can install again.";
/** Never printed on any path ("moved, not deleted" is allowed and expected). */
export const forbiddenWords = [
  "rm -rf",
  "cp -a",
  "rm -r",
  "volume prune",
  "Delete that",
  "delete it",
  "move out",
  "Move these",
  "or delete",
  "Install again to finish",
  "recovery record",
  "Clear what is named above",
];

/** The recovery-command contract (addendum): one plain stdout line carrying the command, just before the terminal event, which ends ` recovery=command`. */
export function expectRecoveryCommand(result, command, action) {
  const out = result.stdout.split("\n");
  const found = out.filter((line) => line.startsWith(recoveryPrefix));
  expect(found).toHaveLength(1);
  expect(found[0].slice(recoveryPrefix.length)).toBe(command);
  const terminal = terminalFailure(result.stdout);
  expect(terminal).toBeDefined();
  expect(out[out.lastIndexOf(terminal) - 1]).toBe(found[0]);
  expect(terminal.endsWith(" recovery=command")).toBe(true);
  expect(terminal).toMatch(new RegExp(` action=${action} `, "u"));
}

/** No recovery command offered: no `recovery-command:` line and no `recovery=` on any event. */
export function expectNoRecoveryField(stdout) {
  expect(stdout.split("\n").filter((line) => line.startsWith(recoveryPrefix))).toEqual([]);
  expect(eventLines(stdout).filter((line) => line.includes("recovery="))).toEqual([]);
}

/** "No command": none on stderr, no `recovery-command:` line, no `recovery=` on any event. */
export function expectNoCommand(result) {
  expect(recoveryCommands(result.stderr)).toEqual([]);
  expectNoRecoveryField(result.stdout);
}

export function expectNoForbiddenWords(stderr) {
  for (const word of forbiddenWords) expect(stderr, `stderr says "${word}"`).not.toContain(word);
}

export function backupsDir(targetDir) {
  return join(targetDir, backupsName);
}

/** Sorted names under <target>/orbit-install-backups; [] when the directory is absent. */
export function backups(targetDir) {
  return existsSync(backupsDir(targetDir)) ? readdirSync(backupsDir(targetDir)).sort() : [];
}

export function modeOf(path) {
  return statSync(path).mode & 0o777;
}

/** The one dated folder this run made (every name not in `earlier`), as a path. */
export function onlyStamp(targetDir, earlier = []) {
  const made = backups(targetDir).filter((name) => !earlier.includes(name));
  expect(made).toHaveLength(1);
  expect(made[0]).toMatch(stampPattern);
  return join(backupsDir(targetDir), made[0]);
}

/** The folder's own tree, leaving out orbit-install-backups/. */
export function ownTree(targetDir) {
  return Object.fromEntries(Object.entries(treeSnapshot(targetDir)).filter(([path]) => path !== `${backupsName}/` && !path.startsWith(`${backupsName}/`)));
}

/** The start record's two entries in a treeSnapshot: .env-orbit and everything under .orbit-secrets. */
export function originalsIn(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([path]) => path === ".env-orbit" || path.startsWith(".orbit-secrets/")));
}

export function closingLine(stderr) {
  return stderr.split("\n").find((line) => line.includes("This install was rolled back"));
}

/** A UTC stamp for `ms`, as `date -u +%Y%m%dT%H%M%SZ` prints it. */
export function stampAt(ms) {
  return new Date(ms).toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");
}

export const personNotesWrite = { FAKE_ENGINE_PERSON_WRITES: JSON.stringify({ path: "notes.txt", content: personNotes }) };

/** B11's knobs: the committed canned engine, the person's notes.txt, then `up` and `down` both fail. */
export function r5DownFailedKnobs({ journal = true } = {}) {
  return { ...committedCanned({ journal }), ...personNotesWrite, FAKE_COMPOSE_UP_FAIL: "1", FAKE_COMPOSE_DOWN_FAIL: "1" };
}

/** Runs a printed command with bash from a scratch directory, through the paste fake and the strict Compose fake. */
export function runPasted(command, stateDir) {
  const scratch = scratchDir("elsewhere");
  const logs = scratchDir("pasted-log");
  const ran = failOnProcessDeadline(
    spawnSync("bash", ["-c", command], {
      cwd: scratch,
      env: { PATH: `${makePasteBin()}:${process.env.PATH}`, HOME: logs, FAKE_STATE_DIR: stateDir, FAKE_COMPOSE_STRICT: "1", FAKE_CALL_LOG: join(logs, "calls.log") },
      encoding: "utf8",
      ...processGuard(),
    }),
    { label: "pasted recovery command" },
  );
  const strict = readOptional(join(stateDir, "strict-log")).split("\n").filter(Boolean);
  return { ran, scratch, loaded: strict.length > 0 ? JSON.parse(strict.at(-1)) : undefined };
}

/** No copy of the folder's files under the state root, the home's .local or TMPDIR. */
export function expectNothingPrivate({ stateRoot, home, tmp }) {
  for (const root of [stateRoot, join(home, ".local"), tmp]) expect(filesNamed(root, [".env-orbit", ".orbit-secrets"]), root).toEqual([]);
}

