// Shared by carry-previous-release.test.mjs and carry-previous-release-more.test.mjs (#2177: the one file was cut in
// two so the chunk's workers run the halves side by side). Not a test file. The helpers, stubs and constants are as
// they were in the one test file. Importing it makes a key folder, the curl stub, the per-test folder clean-up and
// the check that no folder is left behind; the folders carry a tag of their own per test file, so two parts running
// at the same time each look only at their own.

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, expect } from "vitest";
import { failOnProcessDeadline, processGuard } from "../process-budget.mjs";
import { sourcedFiles } from "../test-support/sourced-files.mjs";
import { randomBytes } from "node:crypto";

export const script = new URL("./carry-previous-release.sh", import.meta.url).pathname;
export const repoRoot = new URL("../../", import.meta.url).pathname;

export const API = "https://gitlab.example.test/api/v4";
export const PROJECT = "42";
export const TOKEN = "glcbt-TEST-TOKEN-NOT-REAL";
export const CURRENT = `sha256:${"1".repeat(64)}`;
export const OLDER = `sha256:${"2".repeat(64)}`;
export const THIRD = `sha256:${"3".repeat(64)}`;
export const SIG_BYTES = "STUB-SIG-AAAA+/==";
// The job running the carry: the listing can contain it, and it is never the predecessor.
export const OWN_JOB = 9001;
// The usual predecessor: its record_image job, the sign_evidence job of the same pipeline, and that pipeline.
export const REC = 501;
export const SIGN = 502;
export const PIPE = 7001;

// G-L1 (#1670): every temp folder a test makes is listed here and removed
// after that test; the key folder below lives for the whole file and is
// removed by the last afterAll at the bottom.
// #2177: a tag for the folders of this one test file, so two parts of the file running side by side each find only
// their own folders in the shared temp folder.
export const FILE_TAG = randomBytes(4).toString("hex");
export const testDirs = [];
export const testTempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}${FILE_TAG}-`));
  testDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A throwaway key pair, so a "good" pair carries a signature the real
// verifier's openssl check accepts. Made once per test file.
export const keyDir = mkdtempSync(join(tmpdir(), `carry-previous-key-${FILE_TAG}-`));
export const PRIVATE_KEY = join(keyDir, "key.pem");
export const PUBLIC_KEY = join(keyDir, "cosign.pub");
export const openssl = (args, input) => {
  const r = spawnSync("openssl", args, { input, ...processGuard() });
  if (r.status !== 0) throw new Error(`openssl ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
};
openssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", PRIVATE_KEY]);
openssl(["ec", "-in", PRIVATE_KEY, "-pubout", "-out", PUBLIC_KEY]);
// cosign sign-blob's output: base64 of the DER ECDSA signature over the file.
/* One signature per body: ECDSA signs differently on every call, so tests that
   compare a saved pair with a fresh pair(digest) need the same bytes back. */
export const signatures = new Map();
export const signManifest = (body) => {
  if (!signatures.has(body)) signatures.set(body, openssl(["dgst", "-sha256", "-sign", PRIVATE_KEY], Buffer.from(body)).toString("base64"));
  return signatures.get(body);
};

// The commands the carry and the verifier use (and the usual coreutils beside them), linked into a bare PATH by start({ without }).
export const TOOL_NAMES = [
  "bash", "env", "jq", "openssl", "cosign", "base64", "sha256sum", "mktemp", "rm", "mkdir", "mv", "cp", "ln", "chmod", "cat", "tr", "awk", "sed", "grep",
  "find", "sort", "basename", "dirname", "head", "tail", "wc", "tee", "cut", "dd", "od", "date", "touch", "ls", "stat", "readlink", "realpath",
  "expr", "xargs", "cmp", "diff", "id", "uname", "true", "false", "test", "[", "sleep",
];

export const COSIGN_STUB = [
  "#!/usr/bin/env bash",
  "set -uo pipefail",
  "sig=; manifest=",
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    --signature) sig="$2"; shift 2 ;;',
  "    --key) shift 2 ;;",
  "    --*) shift ;;",
  '    *) manifest="$1"; shift ;;',
  "  esac",
  "done",
  'n="$(cat "$STUB_COSIGN_DIR/count" 2>/dev/null || echo 0)"; n=$((n + 1)); printf %s "$n" > "$STUB_COSIGN_DIR/count"',
  'cp "$manifest" "$STUB_COSIGN_DIR/$n.manifest"',
  'cp "$sig" "$STUB_COSIGN_DIR/$n.sig"',
  // A tool failure is not a verdict: cosign could not run (STUB_COSIGN_TOOL_FAIL), as against rejecting the signature.
  'if [ -n "${STUB_COSIGN_TOOL_FAIL:-}" ]; then echo "stub cosign: cannot run: the trust root could not be fetched" >&2; exit 2; fi',
  'if [ -n "${STUB_COSIGN_TOOL_FAIL_MATCH:-}" ] && grep -qF -- "$STUB_COSIGN_TOOL_FAIL_MATCH" "$manifest"; then echo "stub cosign: cannot run: the trust root could not be fetched" >&2; exit 2; fi',
  'if [ -n "${STUB_COSIGN_REJECT:-}" ]; then echo "stub cosign: invalid signature" >&2; exit 1; fi',
  'if [ -n "${STUB_COSIGN_REJECT_MATCH:-}" ] && grep -qF -- "$STUB_COSIGN_REJECT_MATCH" "$manifest"; then',
  '  echo "stub cosign: invalid signature" >&2; exit 1',
  "fi",
  "exit 0",
  "",
].join("\n");

// The curl stub: a CommonJS program run by node, behind a one-line bash `curl`
// on PATH. Kept as a string (not a function's toString) so no transform of
// this file can change it.
export const CURL_STUB_JS = String.raw`
const fs = require("node:fs");
const argv = process.argv.slice(2);
const env = process.env;
fs.appendFileSync(env.STUB_LOG, "curl" + argv.map(function (a) { return "\x1f" + a; }).join("") + "\x1e");

let output = "";
let url = "";
let headerOk = false;
let writeOut = "";
let dumpHeader = "";
let include = false;
let fail = false;
let failBody = false;
let maxFilesize = null;
// The token travels in a header file (curl -H @file), never in argv, so it
// cannot show in a process listing.
function takeHeader(h) {
  if (h.charAt(0) !== "@") return;
  try {
    if (fs.readFileSync(h.slice(1), "utf8").split("\n").indexOf("JOB-TOKEN: " + env.CI_JOB_TOKEN) >= 0) headerOk = true;
  } catch (e) {}
}
const takesValue = ["--retry", "--retry-delay", "--retry-max-time", "--connect-timeout", "--max-time", "-m", "--proto", "-X", "--request", "-A", "--user-agent", "--max-redirs"];
for (let i = 0; i < argv.length; i++) {
  let a = argv[i];
  let inline = null;
  const eq = a.slice(0, 2) === "--" ? a.indexOf("=") : -1;
  if (eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
  const val = function () { return inline !== null ? inline : argv[++i]; };
  if (a === "-o" || a === "--output") output = val();
  else if (a === "-H" || a === "--header") takeHeader(val());
  else if (a === "-w" || a === "--write-out") writeOut = val();
  else if (a === "-D" || a === "--dump-header") dumpHeader = val();
  else if (a === "--url") url = val();
  else if (a === "--max-filesize") maxFilesize = val();
  else if (a === "-i" || a === "--include") include = true;
  else if (a === "--fail") fail = true;
  else if (a === "--fail-with-body") { fail = true; failBody = true; }
  else if (takesValue.indexOf(a) >= 0) val();
  else if (/^https?:\/\//.test(a)) url = a;
  else if (/^-[A-Za-z]+$/.test(a)) {
    // Combined short flags such as -fsS or -sSfo file.
    for (const c of a.slice(1)) {
      if (c === "f") fail = true;
      else if (c === "i") include = true;
      else if (c === "o") output = argv[++i];
      else if (c === "H") takeHeader(argv[++i]);
      else if (c === "w") writeOut = argv[++i];
      else if (c === "D") dumpHeader = argv[++i];
    }
  }
}
if (!url) process.exit(2);

// A reader that closes early (head -c) ends the write the way it ends curl's: exit 23.
function writeFailed() {
  process.stderr.write("curl: (23) Failure writing output to destination\n");
  process.exit(23);
}
function out(text) {
  const buf = Buffer.from(text);
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(1, buf, off);
    } catch (e) {
      if (e.code === "EAGAIN") continue;
      if (e.code === "EPIPE") writeFailed();
      throw e;
    }
  }
}
function done(status, headers, code) {
  if (writeOut) {
    out(writeOut
      .replace(/%\{http_code\}/g, String(status).padStart(3, "0"))
      .replace(/%header\{([^}]*)\}/g, function (_m, name) {
        for (const k of Object.keys(headers)) if (k.toLowerCase() === name.toLowerCase()) return String(headers[k]);
        return "";
      })
      .replace(/%\{[^}]*\}/g, "")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r"));
  }
  process.exit(code);
}

const api = new URL(env.CI_API_V4_URL);
const u = new URL(url);
const requests = fs.readFileSync(env.STUB_LOG, "utf8").split("\x1e").length - 1;
const listing = "/projects/" + env.CI_PROJECT_ID + "/jobs";
let route;
if (u.origin !== api.origin || u.pathname.indexOf(api.pathname) !== 0) {
  route = { transport: 6 };
} else if (requests > 300) {
  route = { status: 500, body: '{"message":"stub: runaway requests"}' };
} else if (!headerOk) {
  // No token header means GitLab answers 401.
  route = { status: 401, body: '{"message":"401 Unauthorized"}' };
} else {
  const cfg = JSON.parse(fs.readFileSync(env.STUB_CONFIG, "utf8"));
  const path = u.pathname.slice(api.pathname.length);
  const page = u.searchParams.get("page") || "1";
  let key = path === listing ? listing + "#page=" + page : path;
  // A pipeline's job list may be served per page too, keyed "<path>#page=N" (#1556); a plain key serves every page.
  if (/^\/projects\/[^/]+\/pipelines\/[^/]+\/jobs$/.test(path) && cfg.routes[path + "#page=" + page]) key = path + "#page=" + page;
  route = cfg.routes[key];
  if (route && Array.isArray(route.sequence)) {
    // A route served as a sequence of responses: the nth request for the same
    // key (this one is already in the log) gets the nth entry, the last one
    // repeating once the sequence is spent.
    const seen = fs.readFileSync(env.STUB_LOG, "utf8").split("\x1e").filter(Boolean).filter(function (rec) {
      return rec.split("\x1f").some(function (arg) {
        if (arg.indexOf(env.CI_API_V4_URL) !== 0) return false;
        const other = new URL(arg);
        const otherPath = other.pathname.slice(api.pathname.length);
        return (otherPath === listing ? listing + "#page=" + (other.searchParams.get("page") || "1") : otherPath) === key;
      });
    }).length;
    route = route.sequence[Math.min(seen, route.sequence.length) - 1];
  }
  if (!route && path === listing && cfg.endless) {
    route = { headers: { "X-Next-Page": String(Number(page) + 1) }, body: JSON.stringify(cfg.endless) };
  }
  if (!route) route = { status: 404, body: '{"message":"404 Not Found"}' };
}

const status = route.status || 200;
// GitLab sends X-Page on every page of a list (the job list and a pipeline's job list): a list route gets the
// page asked for unless it says otherwise. A header set to null is not sent at all, and one set to a value is sent as is.
const askedPath = u.pathname.slice(api.pathname.length);
const isList = askedPath === listing || /^\/projects\/[^/]+\/pipelines\/[^/]+\/jobs$/.test(askedPath);
const headers = Object.assign(
  { "Content-Type": "application/json" },
  route.chunked ? { "Transfer-Encoding": "chunked" } : {},
  isList ? { "X-Page": u.searchParams.get("page") || "1" } : {},
  route.headers || {},
);
for (const k of Object.keys(headers)) if (headers[k] === null) delete headers[k];
// The body: text (body), bytes (bodyBase64, so an archive can hold any byte) or count bytes of one value (repeat:
// { byte, count }, so a 64 MiB answer needs no 64 MiB route file) (#1556).
const bodyBuf = route.bodyBase64 !== undefined
  ? Buffer.from(route.bodyBase64, "base64")
  : route.repeat ? Buffer.alloc(route.repeat.count, route.repeat.byte) : Buffer.from(route.body === undefined ? "" : route.body);
// --max-filesize N[KMG]: an answer larger than the limit ends curl with exit 63.
// A route marked oversize is larger than any limit, so a test need not know it.
let limit = null;
const sizeArg = maxFilesize === null ? null : /^(\d+)([KkMmGg]?)$/.exec(maxFilesize);
if (sizeArg) limit = Number(sizeArg[1]) * ({ "": 1, k: 1024, m: 1048576, g: 1073741824 })[sizeArg[2].toLowerCase()];
// A chunked route has no declared size, so --max-filesize cannot see it (as with curl): the body is sent whole.
if (limit !== null && !route.transport && !route.chunked && (route.oversize || bodyBuf.length > limit)) {
  process.stderr.write("curl: (63) Maximum file size exceeded\n");
  done(status, headers, 63);
}
if (route.transport) {
  process.stderr.write("curl: (" + route.transport + ") Failed to connect to the host\n");
  done(0, {}, route.transport);
}
if (fail && status >= 400 && !failBody) {
  process.stderr.write("curl: (22) The requested URL returned error: " + status + "\n");
  done(status, headers, 22);
}
const headText = "HTTP/1.1 " + status + " X\r\n" + Object.keys(headers).map(function (k) { return k + ": " + headers[k] + "\r\n"; }).join("") + "\r\n";
if (dumpHeader) {
  if (dumpHeader === "-") out(headText);
  else fs.writeFileSync(dumpHeader, headText);
}
const payload = Buffer.concat([Buffer.from(include ? headText : ""), bodyBuf]);
if (output && output !== "-") {
  try {
    fs.writeFileSync(output, payload);
  } catch (e) {
    if (e.code === "EPIPE") writeFailed();
    throw e;
  }
} else out(payload);
done(status, headers, fail && status >= 400 ? 22 : 0);
`;
export const curlStubFile = join(keyDir, "curl-stub.cjs");
writeFileSync(curlStubFile, CURL_STUB_JS);
export const CURL_WRAPPER = `#!/usr/bin/env bash\nexec "${process.execPath}" "${curlStubFile}" "$@"\n`;

/*
 * Routes, keyed by path under CI_API_V4_URL (no query):
 *   { status = 200, headers, body, transport }  -- transport N is curl exit N
 * The job listing, GET /projects/:id/jobs, is keyed per page: "<path>#page=N".
 * A route may be { sequence: [route, ...] }: the nth request for it gets the nth
 * entry, the last repeating. { oversize: true } is an answer larger than any
 * --max-filesize (curl exit 63). { chunked: true } is an answer with no
 * length header (Transfer-Encoding: chunked), which --max-filesize cannot see:
 * the body is sent whole, however large. Anything unknown answers 404. `endless` (a jobs array) serves every listing
 * page without a route, each pointing at the next, to prove a page cap.
 * After 300 requests the stub answers 500 so a runaway loop ends.
 */
export const listingKey = (page = 1) => `/projects/${PROJECT}/jobs#page=${page}`;
export const pipelineKey = (pipeline) => `/projects/${PROJECT}/pipelines/${pipeline}/jobs`;
export const artifactKey = (jobId, file) => `/projects/${PROJECT}/jobs/${jobId}/artifacts/.orbit-supply-chain/${file}`;
export const jsonBody = (value) => ({ body: JSON.stringify(value) });
export const job = (id, name, { pipeline = 6000 + id, ref = "main", status = "success" } = {}) => ({
  id,
  name,
  status,
  ref,
  stage: "publish",
  pipeline: { id: pipeline, project_id: Number(PROJECT), ref, status: "success" },
});
// A listing of pages, newest job first. Each page is a jobs array or a route
// object (a failing page). Each page carries X-Page and X-Total-Pages, and all but the last X-Next-Page, as GitLab does.
export const listing = (...pages) =>
  Object.fromEntries(
    pages.map((page, i) => [
      listingKey(i + 1),
      {
        headers: { "X-Page": String(i + 1), "X-Total-Pages": String(pages.length), "X-Next-Page": i < pages.length - 1 ? String(i + 2) : "" },
        ...(Array.isArray(page) ? jsonBody(page) : page),
      },
    ]),
  );
export const without = (routes, key) => Object.fromEntries(Object.entries(routes).filter(([k]) => k !== key));

export const manifest = (digest) =>
  `{\n  "image": {"repository": "registry.example/ai/orbit", "digest": "${digest}"},\n  "version": "1.4.0"\n}`;

export const FILES = { manifest: "orbit-release-manifest.json", sig: "orbit-release-manifest.json.sig" };
export const MANIFEST = FILES.manifest;
export const SIG = FILES.sig;
// A manifest and its genuine signature (what the real verifier's openssl check accepts).
export const pair = (digest) => {
  const body = manifest(digest);
  return { body, sig: signManifest(body) };
};

/*
 * What the API serves when the newest successful record_image job on main
 * (REC, in pipeline PIPE) recorded `own` (a { body, sig } pair) and carried
 * `carried` (a pair, or nothing); the same pipeline's sign_evidence job is
 * SIGN and holds the signature of `own`. `jobs` replaces the listing's first page.
 */
export const world = (own, carried, { recId = REC, signId = SIGN, pipeline = PIPE, jobs } = {}) => ({
  ...listing(jobs ?? [job(recId, "record_image", { pipeline })]),
  [pipelineKey(pipeline)]: jsonBody([
    job(signId + 1, "build_image", { pipeline }),
    job(signId, "sign_evidence", { pipeline }),
    job(recId, "record_image", { pipeline }),
  ]),
  [artifactKey(recId, MANIFEST)]: { body: own.body },
  [artifactKey(signId, SIG)]: { body: own.sig },
  ...(carried
    ? {
        [artifactKey(recId, `previous/${MANIFEST}`)]: { body: carried.body },
        [artifactKey(recId, `previous/${SIG}`)]: { body: carried.sig },
      }
    : {}),
});

/*
 * One scripted environment: every call of the script in it shares the work
 * directory (so a --prepare is followed by the final call in the same place),
 * the curl log and the cosign log.
 * ref defaults to "main"; gap is the text of scripts/ci/carry-accepted-gap, when the case has one. Each environment gets its own empty TMPDIR, so
 * leftovers are visible. Verification defaults to accepting; env
 * { STUB_COSIGN_REJECT: "1" } rejects every pair, STUB_COSIGN_REJECT_MATCH
 * rejects only a manifest containing that text. verifications() lists the
 * pairs the verifier was asked about, in order.
 */
export function start({ routes = {}, endless, ref = "main", env = {}, gap, shims = {}, without: missingTools = [] } = {}) {
  const dir = testTempDir("carry-previous-");
  const bin = join(dir, "bin");
  const work = join(dir, "work");
  const tmp = join(dir, "tmp");
  const cosignDir = join(dir, "cosign");
  for (const d of [bin, work, tmp, cosignDir]) mkdirSync(d);
  const cosignStub = join(dir, "cosign-stub.sh");
  writeFileSync(cosignStub, COSIGN_STUB);
  chmodSync(cosignStub, 0o755);
  writeFileSync(join(bin, "curl"), CURL_WRAPPER);
  chmodSync(join(bin, "curl"), 0o755);
  // shims: { name: script text } are commands put ahead of the real ones on PATH.
  for (const [name, text] of Object.entries(shims)) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  const logFile = join(dir, "calls.log");
  writeFileSync(logFile, "");
  const configFile = join(dir, "routes.json");
  writeFileSync(configFile, JSON.stringify({ routes, endless }));

  // A committed break-glass file (scripts/ci/carry-accepted-gap) lives in the
  // repository, so a case that has one runs the carry from a copy of scripts/ci
  // inside the work directory: the file is then found whether the carry looks
  // beside itself or in the working directory.
  let scriptPath = script;
  if (gap !== undefined) {
    const copyDir = join(work, "scripts", "ci");
    mkdirSync(copyDir, { recursive: true });
    const copied = ["carry-previous-release.sh", "verify-release-manifest.sh", "ensure-cosign.sh"];
    for (const name of copied) copyFileSync(join(repoRoot, "scripts", "ci", name), join(copyDir, name));
    // Every file the copied scripts source, and those source in turn (the key rule, lib-trusted-key.sh).
    for (const name of copied) {
      for (const file of sourcedFiles(join(repoRoot, "scripts", "ci", name))) {
        const target = join(work, relative(repoRoot, file));
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(file, target);
      }
    }
    writeFileSync(join(copyDir, "carry-accepted-gap"), gap);
    copyFileSync(join(repoRoot, "scripts", "release-metadata-patterns.sh"), join(work, "scripts", "release-metadata-patterns.sh"));
    scriptPath = join(copyDir, "carry-previous-release.sh");
  }

  // without: ["openssl"] runs the carry with PATH holding only the stub curl and
  // symlinks to the usual tools (TOOL_NAMES), minus those named: a tool that is
  // really missing, as against one that rejects.
  let toolPath = process.env.PATH;
  if (missingTools.length > 0) {
    const tools = join(dir, "tools");
    mkdirSync(tools);
    for (const name of TOOL_NAMES) {
      const found = spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8", ...processGuard() }).stdout.trim();
      if (found.startsWith("/") && !missingTools.includes(name)) symlinkSync(found, join(tools, name));
    }
    toolPath = tools;
  }

  const invoke = (args) =>
    failOnProcessDeadline(
      spawnSync("bash", [scriptPath, ...args], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${toolPath}`,
          CI_API_V4_URL: API,
          CI_PROJECT_ID: PROJECT,
          CI_COMMIT_REF_NAME: ref,
          CI_JOB_ID: String(OWN_JOB),
          CI_JOB_TOKEN: TOKEN,
          TMPDIR: tmp,
          STUB_LOG: logFile,
          STUB_CONFIG: configFile,
          STUB_COSIGN_DIR: cosignDir,
          ORBIT_COSIGN: cosignStub,
          // #1231: the only way a test names its key; COSIGN_PUBLIC_KEY is refused by the key rule.
          // Amendment 2 F: the rehearsal key counts only in a merge request pipeline.
          CI_PIPELINE_SOURCE: "merge_request_event",
          ORBIT_PUBLISH_REHEARSAL: "true",
          ORBIT_REHEARSAL_PUBLIC_KEY: PUBLIC_KEY,
          // No pause between attempts of a retried call (#1607 note 48797), unless a case sets it.
          ORBIT_CARRY_RETRY_SECONDS: "0",
          ...env,
        },
        ...processGuard(),
      }),
      { label: "carry-previous-release" },
    );
  const calls = () =>
    readFileSync(logFile, "utf8")
      .split("\x1e")
      .filter(Boolean)
      .map((call) => call.split("\x1f").filter(Boolean).slice(1));
  const requestedUrls = () => calls().flatMap((argv) => argv.filter((arg) => arg.startsWith(API)));
  const requestedKeys = () => requestedUrls().map((url) => url.slice(API.length));
  // The request paths without their query string.
  const requestedPaths = () => requestedKeys().map((key) => key.split("?")[0]);
  // How many times a route (its key, as in the routes table) was asked for: "not retried" is exactly one.
  const routeKey = (url) => {
    const u = new URL(url);
    const path = u.pathname.slice(new URL(API).pathname.length);
    return path === `/projects/${PROJECT}/jobs` ? `${path}#page=${u.searchParams.get("page") || "1"}` : path;
  };
  const routeCalls = (key) => requestedUrls().filter((url) => routeKey(url) === key).length;
  const listingUrls = () => requestedUrls().filter((url) => url.split("?")[0] === `${API}/projects/${PROJECT}/jobs`);
  const previousDir = join(work, ".orbit-supply-chain", "previous");
  const hasPrevious = () => existsSync(previousDir);
  const previousFiles = () => (existsSync(previousDir) ? readdirSync(previousDir).sort() : []);
  const previous = (name) => readFileSync(join(previousDir, name));
  const supplyChainDir = join(work, ".orbit-supply-chain");
  const supplyChainEntries = () => (existsSync(supplyChainDir) ? readdirSync(supplyChainDir).sort() : []);
  const tmpEntries = () => readdirSync(tmp);
  const verifications = () =>
    readdirSync(cosignDir)
      .filter((name) => name.endsWith(".manifest"))
      .map((name) => parseInt(name, 10))
      .sort((a, b) => a - b)
      .map((n) => ({
        manifest: readFileSync(join(cosignDir, `${n}.manifest`)),
        sig: readFileSync(join(cosignDir, `${n}.sig`)),
      }));
  return {
    invoke,
    calls,
    requestedUrls,
    requestedKeys,
    requestedPaths,
    routeCalls,
    listingUrls,
    hasPrevious,
    previousFiles,
    previous,
    work,
    supplyChainEntries,
    tmpEntries,
    verifications,
  };
}

// One call of the script (default: --prepare).
export function run({ args = ["--prepare"], ...options } = {}) {
  const session = start(options);
  return { ...session, result: session.invoke(args) };
}

/*
 * The job's two calls in order: `--prepare` before the push, then the
 * published digest after it (only if --prepare succeeded, as the job stops
 * otherwise). `result` is the last call made, the one that failed on a failure.
 */
export function carry(options = {}, digest = CURRENT) {
  const session = start(options);
  const prepare = session.invoke(["--prepare"]);
  const final = prepare.status === 0 ? session.invoke([digest]) : null;
  return { ...session, prepare, final, result: final ?? prepare };
}

export const expectNoToken = (result) => {
  expect(result.stdout).not.toContain(TOKEN);
  expect(result.stderr).not.toContain(TOKEN);
};
// The token goes in a header file (curl -H @file): never in curl's argv.
export const expectTokenOnlyInHeaderFile = (r) => {
  expect(r.calls().length).toBeGreaterThan(0);
  for (const argv of r.calls()) {
    expect(argv.join("\n")).not.toContain(TOKEN);
    expect(argv.some((arg) => arg.startsWith("@"))).toBe(true);
  }
};
export const output = (result) => `${result.stdout}${result.stderr}`;
// A missing or mismatched predecessor is an error that names its cause, never
// a silent skip: non-zero exit, a message matching cause (a regexp for the check
// that must be the one that refused; the fixtures carry genuine signatures, so
// the signature check cannot refuse in its place), and nothing under previous/.
export const expectLoudFailure = ({ result, previousFiles, hasPrevious }, cause) => {
  expect(result.status, result.stderr + result.stdout).not.toBe(0);
  expect(result.status, result.stderr + result.stdout).not.toBeNull();
  expect(output(result)).toMatch(cause);
  expect(hasPrevious()).toBe(false);
  expect(previousFiles()).toEqual([]);
};
// --prepare is what failed (so the job stops before the push), cleanly: no
// previous/, no staging directory, no header file left behind, no token printed.
export const expectPrepareFailure = (r, cause) => {
  expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBe(0);
  expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBeNull();
  expect(r.final).toBeNull();
  expectLoudFailure(r, cause);
  expect(r.supplyChainEntries()).toEqual([]);
  expect(r.tmpEntries()).toEqual([]);
  expectNoToken(r.result);
};
// A failure after the push, at the final call: nothing under previous/, token never printed.
export const expectFinalFailure = (r, cause) => {
  expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
  expect(r.final).not.toBeNull();
  expectLoudFailure(r, cause);
  expect(r.tmpEntries()).toEqual([]);
  expectNoToken(r.result);
};
export const savedPair = (r) => ({ body: r.previous(MANIFEST).toString(), sig: r.previous(SIG).toString() });
export const FIRST_RELEASE = (ref = "main") => `no successful record_image job on ${ref}: first release, nothing carried`;
// A first release: the lookup found no predecessor, so --prepare logs it and
// exits 0, nothing is fetched or verified, and previous/ is never created, even
// by the final call (the job still has to pass).
export const expectFirstRelease = (r, ref = "main") => {
  expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
  expect(output(r.prepare)).toContain(FIRST_RELEASE(ref));
  expect(r.final).not.toBeNull();
  expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
  expect(r.hasPrevious()).toBe(false);
  expect(r.previousFiles()).toEqual([]);
  expect(r.requestedPaths().filter((path) => path.includes("/artifacts/"))).toEqual([]);
  expect(r.verifications()).toEqual([]);
  expect(r.tmpEntries()).toEqual([]);
  expectNoToken(r.prepare);
  expectNoToken(r.final);
};

// The ways one API call can fail, with what the message must name.
export const HTTP_FAILURES = [
  ["401", { status: 401, body: '{"message":"401 Unauthorized"}' }, /FAILED: GET \S+ answered HTTP 401 \(check that the job token's allowlist includes this project with read jobs\)/],
  ["403", { status: 403, body: '{"message":"403 Forbidden"}' }, /FAILED: GET \S+ answered HTTP 403 \(check that the job token's allowlist includes this project with read jobs\)/],
  ["500", { status: 500, body: '{"message":"500 Internal Server Error"}' }, /FAILED: GET \S+ answered HTTP 500 after \d+ attempts/],
  ["a transport error", { transport: 7 }, /FAILED: GET \S+ failed with a curl transport error \(curl exit status 7\), so the answer is unknown/],
];

// G-L1 (#1670): the file used to leave carry-previous-* folders in the system
// temp folder on every run. Every folder created while this file ran must be
// gone when it ends (the folders other processes made earlier are not ours).
export const carryFoldersStartedAt = Date.now() - 1000;
export const carryFolders = () =>
  readdirSync(tmpdir(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("carry-previous-") && entry.name.includes(`-${FILE_TAG}-`))
    .map((entry) => entry.name)
    .filter((name) => {
      try {
        return statSync(join(tmpdir(), name)).birthtimeMs >= carryFoldersStartedAt;
      } catch {
        return false;
      }
    });
afterAll(() => {
  const leftover = carryFolders();
  // Removed here only so a failing run does not pile up more folders.
  for (const name of leftover) rmSync(join(tmpdir(), name), { recursive: true, force: true });
  expect(leftover, "carry-previous-* folders left in the temp folder by this file").toEqual([]);
});

// Registered after the check above on purpose: vitest runs afterAll hooks in
// reverse order of registration (sequence.hooks "stack", the default), so
// the file-wide key folder is removed before the check looks.
afterAll(() => {
  rmSync(keyDir, { recursive: true, force: true });
});
