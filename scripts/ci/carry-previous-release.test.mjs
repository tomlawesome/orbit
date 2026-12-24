import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../process-budget.mjs";
import { sourcedFiles } from "../test-support/sourced-files.mjs";

/*
 * scripts/ci/carry-previous-release.sh (#1480) saves the previous build's
 * signed release manifest, from the GitLab jobs API, under
 * .orbit-supply-chain/previous/ so a later consumer can find it with no job
 * ID. It must never leave a silent gap (#1607 D-F1-1, D-F2-1, D-F5): anything
 * it cannot fetch or trust is a loud failure, a non-zero exit with nothing
 * written and a message naming its cause.
 *
 * The interface under test (#1607 review items 1-4):
 *  - the predecessor is the newest job named record_image, status success, on
 *    CI_COMMIT_REF_NAME (GET /projects/:id/jobs?scope[]=success&ref=<ref>&
 *    per_page=100, filtered again on the client, CI_JOB_ID excluded, X-Next-Page
 *    followed to a page cap), not the newest pipeline;
 *  - its manifest, the signature from the sign_evidence job of the same
 *    pipeline, and its own previous/ pair are fetched by job id;
 *  - `carry-previous-release.sh --prepare` runs BEFORE the image push: the
 *    lookup, the fetches, the verification against cosign.pub and the staging.
 *    Any failure fails the job before the push. Nothing is saved under previous/.
 *  - `carry-previous-release.sh <published digest>` runs after the push: it
 *    picks the predecessor pair (or the carried pair when the predecessor's
 *    digest is the published one) and moves it into previous/;
 *  - every API call's HTTP status is read: only a 404 on a by-job artifact
 *    file means "absent"; any other status, a non-JSON listing or a transport
 *    error fails, naming the status and URL, never the token.
 *
 * curl is stubbed on PATH by CURL_STUB below: it serves routes (status code,
 * headers, body, or a transport error) from a JSON file, and honours
 * --output, --write-out (%{http_code}, %header{name}), --dump-header,
 * --include and --fail the way curl does.
 *
 * Before saving, the script runs scripts/ci/verify-release-manifest.sh on each
 * staged pair (the manifest must verify against cosign.pub). That verifier is
 * the real one, not edited: its cosign check is stubbed through ORBIT_COSIGN
 * (a script that accepts, or rejects per STUB_COSIGN_REJECT /
 * STUB_COSIGN_REJECT_MATCH, and keeps a copy of every pair it was asked to
 * verify), and its openssl check runs for real against a throwaway P-256 key
 * (the rehearsal pair, ORBIT_PUBLISH_REHEARSAL=true and
 * ORBIT_REHEARSAL_PUBLIC_KEY, #1231), so a "good" pair carries a genuine signature.
 */
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const script = new URL("./carry-previous-release.sh", import.meta.url).pathname;
const repoRoot = new URL("../../", import.meta.url).pathname;

const API = "https://gitlab.example.test/api/v4";
const PROJECT = "42";
const TOKEN = "glcbt-TEST-TOKEN-NOT-REAL";
const CURRENT = `sha256:${"1".repeat(64)}`;
const OLDER = `sha256:${"2".repeat(64)}`;
const THIRD = `sha256:${"3".repeat(64)}`;
const SIG_BYTES = "STUB-SIG-AAAA+/==";
// The job running the carry: the listing can contain it, and it is never the predecessor.
const OWN_JOB = 9001;
// The usual predecessor: its record_image job, the sign_evidence job of the same pipeline, and that pipeline.
const REC = 501;
const SIGN = 502;
const PIPE = 7001;

// G-L1 (#1670): every temp folder a test makes is listed here and removed
// after that test; the key folder below lives for the whole file and is
// removed by the last afterAll at the bottom.
const testDirs = [];
const testTempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  testDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of testDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A throwaway key pair, so a "good" pair carries a signature the real
// verifier's openssl check accepts. Made once per test file.
const keyDir = mkdtempSync(join(tmpdir(), "carry-previous-key-"));
const PRIVATE_KEY = join(keyDir, "key.pem");
const PUBLIC_KEY = join(keyDir, "cosign.pub");
const openssl = (args, input) => {
  const r = spawnSync("openssl", args, { input, ...processGuard() });
  if (r.status !== 0) throw new Error(`openssl ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
};
openssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", PRIVATE_KEY]);
openssl(["ec", "-in", PRIVATE_KEY, "-pubout", "-out", PUBLIC_KEY]);
// cosign sign-blob's output: base64 of the DER ECDSA signature over the file.
/* One signature per body: ECDSA signs differently on every call, so tests that
   compare a saved pair with a fresh pair(digest) need the same bytes back. */
const signatures = new Map();
const signManifest = (body) => {
  if (!signatures.has(body)) signatures.set(body, openssl(["dgst", "-sha256", "-sign", PRIVATE_KEY], Buffer.from(body)).toString("base64"));
  return signatures.get(body);
};

// The commands the carry and the verifier use (and the usual coreutils beside them), linked into a bare PATH by start({ without }).
const TOOL_NAMES = [
  "bash", "env", "jq", "openssl", "cosign", "base64", "sha256sum", "mktemp", "rm", "mkdir", "mv", "cp", "ln", "chmod", "cat", "tr", "awk", "sed", "grep",
  "find", "sort", "basename", "dirname", "head", "tail", "wc", "tee", "cut", "dd", "od", "date", "touch", "ls", "stat", "readlink", "realpath",
  "expr", "xargs", "cmp", "diff", "id", "uname", "true", "false", "test", "[", "sleep",
];

const COSIGN_STUB = [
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
const CURL_STUB_JS = String.raw`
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
const curlStubFile = join(keyDir, "curl-stub.cjs");
writeFileSync(curlStubFile, CURL_STUB_JS);
const CURL_WRAPPER = `#!/usr/bin/env bash\nexec "${process.execPath}" "${curlStubFile}" "$@"\n`;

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
const listingKey = (page = 1) => `/projects/${PROJECT}/jobs#page=${page}`;
const pipelineKey = (pipeline) => `/projects/${PROJECT}/pipelines/${pipeline}/jobs`;
const artifactKey = (jobId, file) => `/projects/${PROJECT}/jobs/${jobId}/artifacts/.orbit-supply-chain/${file}`;
const jsonBody = (value) => ({ body: JSON.stringify(value) });
const job = (id, name, { pipeline = 6000 + id, ref = "main", status = "success" } = {}) => ({
  id,
  name,
  status,
  ref,
  stage: "publish",
  pipeline: { id: pipeline, project_id: Number(PROJECT), ref, status: "success" },
});
// A listing of pages, newest job first. Each page is a jobs array or a route
// object (a failing page). Each page carries X-Page and X-Total-Pages, and all but the last X-Next-Page, as GitLab does.
const listing = (...pages) =>
  Object.fromEntries(
    pages.map((page, i) => [
      listingKey(i + 1),
      {
        headers: { "X-Page": String(i + 1), "X-Total-Pages": String(pages.length), "X-Next-Page": i < pages.length - 1 ? String(i + 2) : "" },
        ...(Array.isArray(page) ? jsonBody(page) : page),
      },
    ]),
  );
const without = (routes, key) => Object.fromEntries(Object.entries(routes).filter(([k]) => k !== key));

const manifest = (digest) =>
  `{\n  "image": {"repository": "registry.example/ai/orbit", "digest": "${digest}"},\n  "version": "1.4.0"\n}`;

const FILES = { manifest: "orbit-release-manifest.json", sig: "orbit-release-manifest.json.sig" };
const MANIFEST = FILES.manifest;
const SIG = FILES.sig;
// A manifest and its genuine signature (what the real verifier's openssl check accepts).
const pair = (digest) => {
  const body = manifest(digest);
  return { body, sig: signManifest(body) };
};

/*
 * What the API serves when the newest successful record_image job on main
 * (REC, in pipeline PIPE) recorded `own` (a { body, sig } pair) and carried
 * `carried` (a pair, or nothing); the same pipeline's sign_evidence job is
 * SIGN and holds the signature of `own`. `jobs` replaces the listing's first page.
 */
const world = (own, carried, { recId = REC, signId = SIGN, pipeline = PIPE, jobs } = {}) => ({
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
function start({ routes = {}, endless, ref = "main", env = {}, gap, shims = {}, without: missingTools = [] } = {}) {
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
function run({ args = ["--prepare"], ...options } = {}) {
  const session = start(options);
  return { ...session, result: session.invoke(args) };
}

/*
 * The job's two calls in order: `--prepare` before the push, then the
 * published digest after it (only if --prepare succeeded, as the job stops
 * otherwise). `result` is the last call made, the one that failed on a failure.
 */
function carry(options = {}, digest = CURRENT) {
  const session = start(options);
  const prepare = session.invoke(["--prepare"]);
  const final = prepare.status === 0 ? session.invoke([digest]) : null;
  return { ...session, prepare, final, result: final ?? prepare };
}

const expectNoToken = (result) => {
  expect(result.stdout).not.toContain(TOKEN);
  expect(result.stderr).not.toContain(TOKEN);
};
// The token goes in a header file (curl -H @file): never in curl's argv.
const expectTokenOnlyInHeaderFile = (r) => {
  expect(r.calls().length).toBeGreaterThan(0);
  for (const argv of r.calls()) {
    expect(argv.join("\n")).not.toContain(TOKEN);
    expect(argv.some((arg) => arg.startsWith("@"))).toBe(true);
  }
};
const output = (result) => `${result.stdout}${result.stderr}`;
// A missing or mismatched predecessor is an error that names its cause, never
// a silent skip: non-zero exit, a message matching cause (a regexp for the check
// that must be the one that refused; the fixtures carry genuine signatures, so
// the signature check cannot refuse in its place), and nothing under previous/.
const expectLoudFailure = ({ result, previousFiles, hasPrevious }, cause) => {
  expect(result.status, result.stderr + result.stdout).not.toBe(0);
  expect(result.status, result.stderr + result.stdout).not.toBeNull();
  expect(output(result)).toMatch(cause);
  expect(hasPrevious()).toBe(false);
  expect(previousFiles()).toEqual([]);
};
// --prepare is what failed (so the job stops before the push), cleanly: no
// previous/, no staging directory, no header file left behind, no token printed.
const expectPrepareFailure = (r, cause) => {
  expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBe(0);
  expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBeNull();
  expect(r.final).toBeNull();
  expectLoudFailure(r, cause);
  expect(r.supplyChainEntries()).toEqual([]);
  expect(r.tmpEntries()).toEqual([]);
  expectNoToken(r.result);
};
// A failure after the push, at the final call: nothing under previous/, token never printed.
const expectFinalFailure = (r, cause) => {
  expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
  expect(r.final).not.toBeNull();
  expectLoudFailure(r, cause);
  expect(r.tmpEntries()).toEqual([]);
  expectNoToken(r.result);
};
const savedPair = (r) => ({ body: r.previous(MANIFEST).toString(), sig: r.previous(SIG).toString() });
const FIRST_RELEASE = (ref = "main") => `no successful record_image job on ${ref}: first release, nothing carried`;
// A first release: the lookup found no predecessor, so --prepare logs it and
// exits 0, nothing is fetched or verified, and previous/ is never created, even
// by the final call (the job still has to pass).
const expectFirstRelease = (r, ref = "main") => {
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
const HTTP_FAILURES = [
  ["401", { status: 401, body: '{"message":"401 Unauthorized"}' }, /FAILED: GET \S+ answered HTTP 401 \(check that the job token's allowlist includes this project with read jobs\)/],
  ["403", { status: 403, body: '{"message":"403 Forbidden"}' }, /FAILED: GET \S+ answered HTTP 403 \(check that the job token's allowlist includes this project with read jobs\)/],
  ["500", { status: 500, body: '{"message":"500 Internal Server Error"}' }, /FAILED: GET \S+ answered HTTP 500 after \d+ attempts/],
  ["a transport error", { transport: 7 }, /FAILED: GET \S+ failed with a curl transport error \(curl exit status 7\), so the answer is unknown/],
];

describe("carry-previous-release.sh", () => {
  it("normal case: --prepare then the digest saves the predecessor's manifest and signature byte-for-byte", () => {
    const own = pair(OLDER);
    const r = carry({ routes: world(own) });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
    expect(r.tmpEntries()).toEqual([]);
  });

  it("looks the predecessor up by job: lists successful jobs on the ref, then lists that pipeline's jobs, and fetches the manifest from the record_image job, the signature from the same pipeline's sign_evidence job and the record_image job's own previous/ pair, all by job id, with the JOB-TOKEN header from a file, not argv", () => {
    const r = carry({ routes: world(pair(OLDER)) });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    const urls = r.listingUrls();
    expect(urls.length).toBeGreaterThanOrEqual(1);
    const first = new URL(urls[0]).searchParams;
    expect(first.getAll("scope[]")).toEqual(["success"]);
    expect(first.get("ref")).toBe("main");
    expect(first.get("per_page")).toBe("100");
    // The signature comes from the sign_evidence job found in the predecessor's own pipeline.
    const pipelineUrl = r.requestedUrls().find((url) => url.split("?")[0] === `${API}${pipelineKey(PIPE)}`);
    expect(pipelineUrl).toBeDefined();
    // Listed with no scope filter, so a sign_evidence still in flight is seen (#1607 note 48548, item 3).
    expect(new URL(pipelineUrl).searchParams.getAll("scope[]")).toEqual([]);
    const paths = r.requestedPaths();
    expect(paths).toContain(artifactKey(REC, MANIFEST));
    expect(paths).toContain(artifactKey(SIGN, SIG));
    // The predecessor's own carried pair is looked for too (absent here: a 404).
    expect(paths).toContain(artifactKey(REC, `previous/${MANIFEST}`));
    expect(paths).toContain(artifactKey(REC, `previous/${SIG}`));
    // Never the latest-artifacts-by-ref shape, nor a job name in the query.
    expect(r.requestedKeys().filter((key) => key.includes("/jobs/artifacts/") || key.includes("job="))).toEqual([]);
    expectTokenOnlyInHeaderFile(r);
    // ...and the header file is deleted when the script ends: the script's TMPDIR is empty.
    expect(r.tmpEntries()).toEqual([]);
  });

  it("fetches the predecessor's manifest once: manifest and signature come from one build by job id, so there is no second download to compare", () => {
    const r = carry({ routes: world(pair(OLDER)) });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.requestedPaths().filter((path) => path === artifactKey(REC, MANIFEST))).toHaveLength(1);
    expect(r.requestedPaths().filter((path) => path === artifactKey(SIGN, SIG))).toHaveLength(1);
  });

  it("URL-encodes the slash in a branch name in the listing, and matches jobs on the decoded ref", () => {
    const own = pair(OLDER);
    const r = carry({
      ref: "hotfix/x",
      routes: world(own, undefined, {
        jobs: [job(601, "record_image", { ref: "hotfix/y", pipeline: 7101 }), job(REC, "record_image", { ref: "hotfix/x", pipeline: PIPE })],
      }),
    });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    const urls = r.listingUrls();
    expect(urls.length).toBeGreaterThanOrEqual(1);
    expect(new URL(urls[0]).search).toContain("ref=hotfix%2Fx");
    expect(urls[0]).not.toContain("hotfix/x");
  });

  it("a predecessor whose digest is not the published one is picked even when it carries a pair of its own", () => {
    const own = pair(OLDER);
    const r = carry({ routes: world(own, pair(THIRD)) }, CURRENT);
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
  });

  describe("--prepare and the digest call (#1607 item 4)", () => {
    it("--prepare alone does the lookup, fetches and verifies the pair against cosign.pub, and saves nothing under previous/", () => {
      const own = pair(OLDER);
      const r = run({ routes: world(own) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
      expect(r.previousFiles()).toEqual([]);
      expect(r.requestedPaths()).toContain(artifactKey(REC, MANIFEST));
      const seen = r.verifications();
      expect(seen).toHaveLength(1);
      expect(seen[0].manifest.equals(Buffer.from(own.body))).toBe(true);
      expect(seen[0].sig.equals(Buffer.from(own.sig))).toBe(true);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.result);
    });

    it("the digest call without a --prepare before it fails, saying nothing was staged, and saves nothing", () => {
      const r = run({ args: [CURRENT], routes: world(pair(OLDER)) });
      expectLoudFailure(r, /FAILED: nothing was staged: carry-previous-release\.sh --prepare must run \(and pass\) before the image push/);
      expectNoToken(r.result);
    });

    it("the digest call saves the pick in one rename: previous/ appears complete, with exactly the two files", () => {
      const own = pair(OLDER);
      const r = carry({ routes: world(own) });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    });
  });

  describe("finding the predecessor by record_image job (#1607 item 2)", () => {
    it("a web or schedule pipeline (no record_image) newer than the predecessor does not hide it", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: world(own, undefined, {
          jobs: [
            job(701, "lint", { pipeline: 7201 }),
            job(702, "unit", { pipeline: 7201 }),
            job(703, "sign_evidence", { pipeline: 7201 }),
            job(REC, "record_image", { pipeline: PIPE }),
          ],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
      // Nothing was fetched from the newer pipeline.
      expect(r.requestedKeys().filter((key) => key.includes("7201") || key.includes("/jobs/70"))).toEqual([]);
    });

    it("a predecessor on page 2 is found, following X-Next-Page", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: {
          ...world(own),
          ...listing([job(701, "lint", { pipeline: 7201 }), job(702, "unit", { pipeline: 7201 })], [job(REC, "record_image", { pipeline: PIPE })]),
        },
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      const urls = r.listingUrls();
      expect(urls).toHaveLength(2);
      expect(new URL(urls[1]).searchParams.get("page")).toBe("2");
      expect(new URL(urls[1]).searchParams.get("per_page")).toBe("100");
    });

    it("the newest record_image job wins over an older one", () => {
      const newer = pair(OLDER);
      const r = carry({
        routes: world(newer, undefined, {
          recId: 601,
          signId: 602,
          pipeline: 7101,
          jobs: [job(601, "record_image", { pipeline: 7101 }), job(REC, "record_image", { pipeline: PIPE })],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(newer.body))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes(`/jobs/${REC}/`) && !key.includes("/previous/"))).toEqual([]);
      expect(r.requestedKeys().filter((key) => key.includes(`/pipelines/${PIPE}/`))).toEqual([]);
    });

    // #2127: a record_image that ended early (exit 86, allowed to fail) has the status
    // `failed` though its pipeline's sign_evidence succeeded. It records no build.
    it("a newer record_image with status failed on the same ref, in a pipeline whose sign_evidence succeeded, is passed over for the real build before it", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: {
          ...world(own, undefined, {
            jobs: [job(601, "record_image", { pipeline: 7101, status: "failed" }), job(REC, "record_image", { pipeline: PIPE })],
          }),
          [pipelineKey(7101)]: jsonBody([job(603, "sign_evidence", { pipeline: 7101 }), job(601, "record_image", { pipeline: 7101, status: "failed" })]),
          [artifactKey(601, MANIFEST)]: { body: pair(THIRD).body },
          [artifactKey(603, SIG)]: { body: pair(THIRD).sig },
        },
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes("7101") || key.includes("/jobs/601/") || key.includes("/jobs/603/"))).toEqual([]);
    });

    it("a record_image job of another ref in the listing (ref is an undocumented filter) is skipped", () => {
      const own = pair(OLDER);
      const r = carry({
        routes: world(own, undefined, {
          jobs: [job(601, "record_image", { ref: "other", pipeline: 7101 }), job(REC, "record_image", { pipeline: PIPE })],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes("7101") || key.includes("/jobs/601/"))).toEqual([]);
    });

    it("CI_JOB_ID's own job is never picked, even when it is the newest record_image job listed", () => {
      const own = pair(OLDER);
      const r = carry({
        env: { CI_JOB_ID: "601" },
        routes: world(own, undefined, {
          jobs: [job(601, "record_image", { pipeline: 7101 }), job(REC, "record_image", { pipeline: PIPE })],
        }),
      });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
      expect(r.requestedKeys().filter((key) => key.includes("7101") || key.includes("/jobs/601/"))).toEqual([]);
    });

    describe("first release: no successful record_image job on the ref in the whole listing", () => {
      it.each([
        ["an empty listing", () => listing([])],
        ["a listing of other jobs only", () => listing([job(701, "lint", { pipeline: 7201 }), job(702, "sign_evidence", { pipeline: 7201 })])],
        ["only a record_image job of another ref", () => listing([job(601, "record_image", { ref: "other", pipeline: 7101 })])],
        ["only the running job itself", () => listing([job(OWN_JOB, "record_image", { pipeline: 7301 })])],
      ])("%s: logs the first-release line, saves nothing and exits 0", (_label, routes) => {
        expectFirstRelease(carry({ routes: routes() }));
      });

      it("every page is read before it is called a first release", () => {
        const r = carry({ routes: listing([job(701, "lint", { pipeline: 7201 })], [job(702, "unit", { pipeline: 7201 })], []) });
        expectFirstRelease(r);
        expect(r.listingUrls()).toHaveLength(3);
      });

      it("names the ref in the line", () => {
        expectFirstRelease(carry({ ref: "hotfix/x", routes: listing([]) }), "hotfix/x");
      });
    });

    it("the page cap reached with no match fails, saying the cap was reached, and is never read as a first release", () => {
      const r = carry({ endless: [job(701, "lint", { pipeline: 7201 }), job(702, "unit", { pipeline: 7201 })] });
      expectPrepareFailure(r, /FAILED: reached the page cap \(\d+ pages of 100 jobs\) listing \S+ without finding a record_image job, so this cannot be called a first release/);
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
      // It stopped by itself, at a fixed cap, not at the stub's runaway guard.
      const pages = r.listingUrls().length;
      expect(pages).toBeGreaterThan(1);
      expect(pages).toBeLessThan(300);
    });

    it("a predecessor whose pipeline has no successful sign_evidence fails, naming that pipeline and telling to retry its sign_evidence job, and does not fall back to an older build", () => {
      const r = carry({
        routes: {
          // An older build that would verify.
          ...world(pair(THIRD), undefined, { recId: 401, signId: 402, pipeline: 7000, jobs: [] }),
          ...world(pair(OLDER), undefined, {
            jobs: [job(REC, "record_image", { pipeline: PIPE }), job(401, "record_image", { pipeline: 7000 })],
          }),
          // The predecessor pipeline's successful jobs, with no sign_evidence among them.
          [pipelineKey(PIPE)]: jsonBody([job(503, "build_image", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]),
        },
      });
      expectPrepareFailure(r, /sign_evidence/);
      expect(output(r.prepare)).toContain(String(PIPE));
      expect(output(r.prepare)).toMatch(/retry/i);
      expect(r.requestedKeys().filter((key) => key.includes("/jobs/401/") || key.includes("/pipelines/7000/"))).toEqual([]);
    });
  });

  describe("telling \"not found\" from \"could not ask\" (#1607 item 3)", () => {
    const LISTING_URL = `${API}/projects/${PROJECT}/jobs`;

    describe.each([
      ["the job listing", () => `${LISTING_URL}`, (response) => ({ ...world(pair(OLDER)), [listingKey(1)]: response })],
      [
        "the second page of the job listing",
        () => `${LISTING_URL}`,
        (response) => ({
          ...world(pair(OLDER)),
          ...listing([job(701, "lint", { pipeline: 7201 })], response),
        }),
      ],
      [
        "the predecessor pipeline's job listing",
        () => `${API}${pipelineKey(PIPE)}`,
        (response) => ({ ...world(pair(OLDER)), [pipelineKey(PIPE)]: response }),
      ],
    ])("%s", (_where, url, routesWith) => {
      it.each(HTTP_FAILURES)("answering %s fails, naming the status and the URL, never the token", (_label, response, status) => {
        const r = carry({ routes: routesWith(response) });
        expectPrepareFailure(r, status);
        expect(output(r.prepare)).toContain(url());
      });

      it("answering 404 fails, naming the status and the URL: a 404 here is not \"absent\"", () => {
        const r = carry({ routes: routesWith({ status: 404, body: '{"message":"404 Not Found"}' }) });
        expectPrepareFailure(r, /404/);
        expect(output(r.prepare)).toContain(url());
        // Not mistaken for a first release.
        expect(output(r.prepare)).not.toContain("first release, nothing carried");
      });
    });

    it.each([
      ["not JSON", "<html>bad gateway</html>"],
      ["empty", ""],
    ])("a job listing that is %s fails, naming the URL, and is not a first release", (_label, body) => {
      const r = carry({ routes: { ...world(pair(OLDER)), [listingKey(1)]: { body } } });
      expectPrepareFailure(r, /FAILED: GET \S+ did not answer a JSON array of jobs/);
      expect(output(r.prepare)).toContain(LISTING_URL);
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
    });

    describe.each([
      ["the predecessor's manifest", artifactKey(REC, MANIFEST)],
      ["the signature", artifactKey(SIGN, SIG)],
      ["the carried manifest", artifactKey(REC, `previous/${MANIFEST}`)],
      ["the carried signature", artifactKey(REC, `previous/${SIG}`)],
    ])("fetching %s", (_what, key) => {
      it.each(HTTP_FAILURES)("answering %s fails, naming the status and the URL, nothing written", (_label, response, status) => {
        const r = carry({ routes: { ...world(pair(OLDER), pair(THIRD)), [key]: response } });
        expectPrepareFailure(r, status);
        expect(output(r.prepare)).toContain(`${API}${key}`);
      });
    });

    it("a 404 on the predecessor's manifest fails loud naming record_image and the job, nothing written", () => {
      const r = carry({ routes: without(world(pair(OLDER)), artifactKey(REC, MANIFEST)) });
      expectPrepareFailure(r, /record_image/);
      expect(output(r.prepare)).toContain(String(REC));
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
    });

    it("a 404 on the signature fails loud naming sign_evidence, and no manifest is left behind", () => {
      const r = carry({ routes: without(world(pair(OLDER)), artifactKey(SIGN, SIG)) });
      expectPrepareFailure(r, /sign_evidence/);
      expect(existsSync(join(r.work, ".orbit-supply-chain", "previous", MANIFEST))).toBe(false);
    });

    it("a 404 on the carried pair means that file is absent, not a failure of --prepare", () => {
      const r = run({ routes: world(pair(OLDER)) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
    });
  });

  describe("rebuild: the published digest is the predecessor's", () => {
    it("the digest call carries the predecessor's own previous/ pair, fetched by the predecessor's job id", () => {
      const carried = pair(OLDER);
      const own = pair(CURRENT);
      const r = carry({ routes: world(own, carried) }, CURRENT);
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(r.previous(MANIFEST).equals(Buffer.from(carried.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(carried.sig))).toBe(true);
      const paths = r.requestedPaths();
      expect(paths).toContain(artifactKey(REC, `previous/${MANIFEST}`));
      expect(paths).toContain(artifactKey(REC, `previous/${SIG}`));
      expect(r.requestedKeys().filter((key) => key.includes("/jobs/artifacts/") || key.includes("job="))).toEqual([]);
      expectNoToken(r.final);
    });

    it("without a carried pair: --prepare passes, the digest call fails naming the digest and the missing carried pair, nothing written", () => {
      const r = carry({ routes: world(pair(CURRENT)) }, CURRENT);
      expectFinalFailure(r, /FAILED: rebuild of the published digest sha256:[0-9a-f]{64}, and the build being rebuilt has no carried pair \(previous\/orbit-release-manifest\.json and previous\/orbit-release-manifest\.json\.sig\), so there is nothing to carry/);
      expect(output(r.final)).toContain(CURRENT);
    });

    it("with a carried manifest but no carried signature: fails loud naming the signature, nothing written", () => {
      const r = carry({ routes: without(world(pair(CURRENT), pair(OLDER)), artifactKey(REC, `previous/${SIG}`)) }, CURRENT);
      expectLoudFailure(r, /carried a manifest \(previous\/orbit-release-manifest\.json\) but no carried signature \(previous\/orbit-release-manifest\.json\.sig\)/);
    });

    it("whose carried manifest is also the published digest: fails naming the digest, nothing written", () => {
      // The carried pair is genuine, so only the carried-is-published check can refuse it.
      const r = carry({ routes: world(pair(CURRENT), pair(CURRENT)) }, CURRENT);
      expectFinalFailure(r, /FAILED: the carried manifest names the published digest sha256:[0-9a-f]{64} too, so previous\/ would point at itself/);
      expect(output(r.final)).toContain(CURRENT);
    });
  });

  it.each([
    ["not JSON", "this is not json {"],
    ["empty", ""],
    ["JSON with no image", JSON.stringify({ version: "1.4.0" })],
    ["image without a digest", JSON.stringify({ image: { repository: "r" } })],
    ["digest that is not a string", JSON.stringify({ image: { repository: "r", digest: 12345 } })],
  ])("fetched manifest is %s: fails loud naming the digest, nothing written", (_label, body) => {
    const r = carry({ routes: world({ body, sig: signManifest(body) }) });
    expectLoudFailure(r, /FAILED: the fetched manifest has no readable image digest/);
    expect(r.hasPrevious()).toBe(false);
  });

  it("never prints the job token, on success or on failure", () => {
    const ok = carry({ routes: world(pair(OLDER)) });
    expect(ok.result.status, ok.result.stderr + ok.result.stdout).toBe(0);
    expectNoToken(ok.prepare);
    expectNoToken(ok.final);
    const failed = carry({ routes: { ...world(pair(OLDER)), [listingKey(1)]: { status: 401, body: '{"message":"401 Unauthorized"}' } } });
    expect(failed.result.status, failed.result.stderr + failed.result.stdout).not.toBe(0);
    expectNoToken(failed.result);
    expectTokenOnlyInHeaderFile(failed);
  });

  it("without arguments exits 2 with a usage message on stderr and fetches nothing", () => {
    const r = run({ args: [] });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(2);
    expect(r.result.stderr.toLowerCase()).toContain("usage");
    expect(r.calls()).toEqual([]);
    expect(r.previousFiles()).toEqual([]);
  });

  it("with an empty digest argument exits 2 with a usage message on stderr", () => {
    const r = run({ args: [""] });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(2);
    expect(r.result.stderr.toLowerCase()).toContain("usage");
    expect(r.calls()).toEqual([]);
  });

  describe("verification against cosign.pub (#1480)", () => {
    it("(a) the verifier rejects the staged pair: --prepare fails loud saying the manifest does not verify, previous/ absent, no leftovers, token never printed", () => {
      const { body, sig } = pair(OLDER);
      const r = carry({ env: { STUB_COSIGN_REJECT: "1" }, routes: world({ body, sig }) });
      expectPrepareFailure(r, /does not verify/i);
      // The verifier really ran on the pair the script fetched.
      const seen = r.verifications();
      expect(seen).toHaveLength(1);
      expect(seen[0].manifest.equals(Buffer.from(body))).toBe(true);
      expect(seen[0].sig.equals(Buffer.from(sig))).toBe(true);
    });

    it("(a) a signature that is not a real signature over the manifest (even if cosign were fooled) fails --prepare loud, nothing written", () => {
      const r = carry({ routes: world({ body: manifest(OLDER), sig: SIG_BYTES }) });
      expectPrepareFailure(r, /does not verify/i);
    });

    it("(b) the verifier accepts: the pair is saved byte-for-byte, and the verifier saw exactly that pair", () => {
      const { body, sig } = pair(OLDER);
      const r = carry({ routes: world({ body, sig }) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
        expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(r.previous(MANIFEST).equals(Buffer.from(body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(sig))).toBe(true);
      const seen = r.verifications();
      expect(seen).toHaveLength(1);
      expect(seen[0].manifest.equals(Buffer.from(body))).toBe(true);
      expect(seen[0].sig.equals(Buffer.from(sig))).toBe(true);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.final);
    });

    // Changed by #1607 note 48805, item 1: the carried pair is judged where it is used, so a rejection no longer fails --prepare.
    it("(c) the predecessor's carried pair is verified in --prepare too; a rejecting verifier is recorded as a verdict, --prepare passes, and the rebuild's digest call fails naming it", () => {
      const own = pair(CURRENT);
      const carried = pair(OLDER);
      const r = carry({
        // Reject only the carried pair, so the predecessor's own pair cannot be what fails.
        env: { STUB_COSIGN_REJECT_MATCH: OLDER },
        routes: world(own, carried),
      });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.verifications().some((v) => v.manifest.equals(Buffer.from(carried.body)))).toBe(true);
      expectFinalFailure(r, /does not verify/i);
    });

    it("(c) rebuild: an accepted carried pair is saved byte-for-byte after both pairs were verified", () => {
      const own = pair(CURRENT);
      const carried = pair(OLDER);
      const r = carry({ routes: world(own, carried) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(r.previous(MANIFEST).equals(Buffer.from(carried.body))).toBe(true);
      expect(r.previous(SIG).equals(Buffer.from(carried.sig))).toBe(true);
      const seen = r.verifications();
      expect(seen.some((v) => v.manifest.equals(Buffer.from(carried.body)))).toBe(true);
      expect(seen.some((v) => v.manifest.equals(Buffer.from(own.body)))).toBe(true);
    });

    const HEX = "a1b2c3d4".repeat(8);
    it.each([
      ["uppercase prefix", `SHA256:${HEX}`],
      ["uppercase hex", `sha256:${HEX.toUpperCase()}`],
      ["63 hex digits", `sha256:${HEX.slice(1)}`],
      ["65 hex digits", `sha256:${HEX}a`],
      ["a non-hex character", `sha256:${HEX.slice(1)}g`],
      ["no prefix", HEX],
      ["a trailing newline and a fake line", `sha256:${HEX}\n[fake]`],
      ["a trailing escape sequence", `sha256:${HEX}\u001b[31m`],
    ])("(d) fetched digest with %s: fails loud, nothing written", (_label, digest) => {
      const r = carry({ routes: world(pair(digest)) });
      expectLoudFailure(r, /FAILED: the fetched manifest has no readable image digest/);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.result);
    });

    it("(d) rebuild: a carried manifest whose digest is malformed fails loud, nothing written", () => {
      const r = carry({ routes: world(pair(CURRENT), pair(`SHA256:${HEX}`)) });
      expectLoudFailure(r, /the pair the build being rebuilt carried is bad \(the carried manifest has no readable image digest\)/);
      expectNoToken(r.result);
    });
  });

  /*
   * #1607 D-F1-1, D-F2-1. The agreed target is a fail-loud, idempotent carry:
   * a missing or mismatched predecessor is an error that names its cause; re-running
   * the carry (or the validation that feeds it) gives the same result; the manifest
   * and the signature saved together always come from the same build, which a job id
   * now guarantees (D-F5, a first release, is "finding the predecessor" above).
   */
  describe("fail loud and idempotent (#1607)", () => {
    describe("D-F1-1: validation re-run by hand on preview after a failed push", () => {
      it("a re-run of the same digest carries the same predecessor, however often it is re-run, and the next build then finds this build", () => {
        const older = pair(OLDER);
        const own = pair(CURRENT);
        const first = carry({ routes: world(older) });
        expect(first.result.status, first.result.stderr + first.result.stdout).toBe(0);
        // The re-run: the newest successful record_image job now recorded CURRENT and carried what `first` saved.
        const rerun1 = carry({ routes: world(own, savedPair(first)) }, CURRENT);
        const rerun2 = carry({ routes: world(own, savedPair(first)) }, CURRENT);
        for (const r of [rerun1, rerun2]) {
          expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
          expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
          expect(r.previous(MANIFEST).equals(Buffer.from(older.body))).toBe(true);
          expect(r.previous(SIG).equals(Buffer.from(older.sig))).toBe(true);
        }
        // The next build, a new digest, finds the re-run's own manifest, not nothing.
        const next = carry({ routes: world(own, savedPair(first)) }, THIRD);
        expect(next.result.status, next.result.stderr + next.result.stdout).toBe(0);
        expect(next.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
        expect(next.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
      });

      it("a re-run whose predecessor never carried a pair fails loud, naming the digest and the missing carried pair, the same way each time", () => {
        const own = pair(CURRENT);
        const first = carry({ routes: world(own) }, CURRENT);
        const second = carry({ routes: world(own) }, CURRENT);
        for (const r of [first, second]) {
          expectFinalFailure(r, /FAILED: rebuild of the published digest sha256:[0-9a-f]{64}, and the build being rebuilt has no carried pair \(previous\/orbit-release-manifest\.json and previous\/orbit-release-manifest\.json\.sig\), so there is nothing to carry/);
          expect(output(r.final)).toContain(CURRENT);
        }
        // Idempotent: the same inputs give the same refusal.
        expect(second.final.status, second.final.stderr + second.final.stdout).toBe(first.final.status);
        expect(output(second.final)).toBe(output(first.final));
      });
    });

    describe("D-F2-1: a re-run build mixing a manifest and a signature from different builds", () => {
      const MIX_CAUSE = /manifest does not verify against cosign\.pub \(its manifest and signature may come from different builds\)/;
      const signatureOfAnotherBuild = signManifest(manifest(THIRD));

      // Changed by #1607 note 48805, item 1: the carried pair's verdict is read only by the rebuild's digest call, after the push.
      it("rebuild: a carried manifest with the carried signature of another build passes --prepare and fails the digest call loud, nothing written", () => {
        const r = carry({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signatureOfAnotherBuild }) }, CURRENT);
        expectFinalFailure(r, MIX_CAUSE);
      });

      it("normal build: a manifest with a signature of another build fails --prepare loud, nothing written", () => {
        const r = carry({ routes: world({ body: manifest(OLDER), sig: signatureOfAnotherBuild }) });
        expectPrepareFailure(r, MIX_CAUSE);
      });

      it("a mismatch is refused the same way on every re-run", () => {
        const options = () => ({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signatureOfAnotherBuild }) });
        const first = carry(options(), CURRENT);
        const second = carry(options(), CURRENT);
        expectFinalFailure(first, MIX_CAUSE);
        expectFinalFailure(second, MIX_CAUSE);
        expect(second.result.status, second.result.stderr + second.result.stdout).toBe(first.result.status);
        expect(output(second.final)).toBe(output(first.final));
      });

      it("whatever is saved is one build's manifest with that same build's signature", () => {
        const r = carry({ routes: world(pair(OLDER)) });
        expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
        // The saved signature verifies the saved manifest, with the real key.
        const sigFile = join(keyDir, "saved.sig");
        const manifestFile = join(keyDir, "saved.json");
        writeFileSync(sigFile, Buffer.from(r.previous(SIG).toString(), "base64"));
        writeFileSync(manifestFile, r.previous(MANIFEST));
        const verified = openssl(["dgst", "-sha256", "-verify", PUBLIC_KEY, "-signature", sigFile, manifestFile]);
        expect(verified.toString()).toMatch(/Verified OK/);
      });
    });
  });
});

/*
 * The publish job's order (#1607 item 4): --prepare must run, and be able to
 * fail the job, before anything is pushed; the final carry comes after the push
 * because the registry digest exists only then. A static read of
 * .gitlab-ci.yml's record_image script (no YAML library in the repo, so the
 * job's block is cut out by its indentation and comment lines dropped).
 */
describe("record_image in .gitlab-ci.yml runs the carry around the push (#1607 item 4)", () => {
  const ci = readFileSync(join(repoRoot, ".gitlab-ci.yml"), "utf8").split("\n");
  const startLine = ci.findIndex((line) => line === "record_image:");
  const endLine = ci.findIndex((line, i) => i > startLine && /^[A-Za-z_.]/.test(line));
  const block = ci.slice(startLine, endLine === -1 ? undefined : endLine).filter((line) => !/^\s*#/.test(line));
  const text = block.join("\n");
  const indexOf = (needle) => text.indexOf(needle);
  const PREPARE = "carry-previous-release.sh --prepare";
  const FINAL = 'carry-previous-release.sh "$published_digest"';
  // The image push step is the one that sets published_digest (after the registry returns it).
  const PUSH = "published_digest=";

  it("finds the record_image job", () => {
    expect(startLine).toBeGreaterThanOrEqual(0);
    expect(text).toContain("script:");
  });

  it("calls carry-previous-release.sh --prepare, once, before the image push step", () => {
    expect(text.split(PREPARE).length - 1).toBe(1);
    expect(indexOf(PUSH)).toBeGreaterThan(0);
    expect(indexOf(PREPARE)).toBeGreaterThan(0);
    expect(indexOf(PREPARE)).toBeLessThan(indexOf(PUSH));
    expect(indexOf(PREPARE)).toBeLessThan(indexOf("publish-image.sh"));
  });

  it("calls carry-previous-release.sh \"$published_digest\" after the push, once", () => {
    expect(text.split(FINAL).length - 1).toBe(1);
    // --prepare is there too, so "after it" means something.
    expect(indexOf(PREPARE)).toBeGreaterThan(0);
    expect(indexOf(FINAL)).toBeGreaterThan(indexOf(PUSH));
    expect(indexOf(FINAL)).toBeGreaterThan(indexOf(PREPARE));
  });

  it("--prepare failing leaves no push: nothing on its line swallows the exit status, and it is a step of its own before the push", () => {
    const line = block.find((l) => l.includes(PREPARE));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/\|\||;|&\s*$|\|\s*true/);
    const finalLine = block.find((l) => l.includes(FINAL));
    expect(finalLine).toBeDefined();
    expect(finalLine).not.toMatch(/\|\||;|&\s*$|\|\s*true/);
    // Every script item before the one that pushes ends with --prepare passing (GitLab stops the job at the first failing item).
    expect(block.indexOf(line)).toBeLessThan(block.findIndex((l) => l.includes(PUSH)));
  });
});

describe("the ORBIT_CARRY_NO_PREDECESSOR override is gone (#1607 item 2)", () => {
  it.each([
    ["scripts/ci/carry-previous-release.sh"],
    [".gitlab-ci.yml"],
    ["docs/releasing.md"],
  ])("%s does not mention it", (file) => {
    expect(readFileSync(join(repoRoot, file), "utf8")).not.toContain("ORBIT_CARRY_NO_PREDECESSOR");
  });
});

/*
 * The three deadlocks of #1607 note 48548 (the ruling on the review of
 * fix/1607-check-gaps), and the Low about --max-filesize. The rule behind all
 * three: a stuck preview or hotfix release recovers by an ordinary push, a job
 * retry or waiting, never by a hand-started pipeline or a CI variable.
 */

// More throwaway keys, made at run time like the first one. Nothing here is
// committed; the private halves live in the temp directory only.
const makeKey = (name) => {
  const privateKey = join(keyDir, `${name}.pem`);
  const publicKey = join(keyDir, `${name}.pub`);
  openssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", privateKey]);
  openssl(["ec", "-in", privateKey, "-pubout", "-out", publicKey]);
  return { privateKey, publicKey };
};
const RETIRED_KEY = makeKey("retired");
const STRANGER_KEY = makeKey("stranger");
const pairSignedBy = (key, digest) => {
  const body = manifest(digest);
  return { body, sig: openssl(["dgst", "-sha256", "-sign", key.privateKey], Buffer.from(body)).toString("base64") };
};
const RETIRED_NAME = "2026-01-15.pub";

// A trust root as the repository has it: cosign.pub (the test key, so pairs from pair() verify)
// and, when asked, cosign-retired/<date>.pub beside it. In a rehearsal the carry finds the
// directory next to ORBIT_REHEARSAL_PUBLIC_KEY (#1231), so no other setting is needed.
const trustRoot = (retired) => {
  const dir = testTempDir("carry-previous-root-");
  copyFileSync(PUBLIC_KEY, join(dir, "cosign.pub"));
  if (retired.length > 0) {
    mkdirSync(join(dir, "cosign-retired"));
    for (const [name, file] of retired) copyFileSync(file, join(dir, "cosign-retired", name));
  }
  return { ORBIT_REHEARSAL_PUBLIC_KEY: join(dir, "cosign.pub") };
};

describe("key rotation: retired public keys verify old builds (#1607 note 48548, item 1)", () => {
  it("a pair signed by a retired key in cosign-retired/ beside cosign.pub passes --prepare, the log names that file, and the pair is carried", () => {
    const own = pairSignedBy(RETIRED_KEY, OLDER);
    const r = carry({ routes: world(own), env: trustRoot([[RETIRED_NAME, RETIRED_KEY.publicKey]]) });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(RETIRED_NAME);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });

  it("a pair signed by neither cosign.pub nor a retired key fails --prepare, naming both files", () => {
    const r = carry({
      routes: world(pairSignedBy(STRANGER_KEY, OLDER)),
      env: trustRoot([[RETIRED_NAME, RETIRED_KEY.publicKey]]),
    });
    expectPrepareFailure(r, /cosign\.pub/);
    expect(output(r.prepare)).toContain(RETIRED_NAME);
  });

  describe("with no cosign-retired/ directory, behaving exactly as before", () => {
    it("a pair signed by cosign.pub passes and is carried", () => {
      const own = pair(OLDER);
      const r = carry({ routes: world(own), env: trustRoot([]) });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    });

    it("a pair signed by any other key fails, naming cosign.pub and no retired file", () => {
      const r = carry({ routes: world(pairSignedBy(RETIRED_KEY, OLDER)), env: trustRoot([]) });
      expectPrepareFailure(r, /does not verify against cosign\.pub/);
      expect(output(r.prepare)).not.toContain("cosign-retired");
    });
  });
});

/*
 * Amendment to the #1231 ruling (2026-11-27), C: the rule for which public key
 * is trusted is one sourced helper, so the carry, which verifies the build
 * before this one on a push, answers to it like the two verifiers. The carry
 * drops its own COSIGN_PUBLIC_KEY default and no longer hands the variable on;
 * retired keys reach the verifier as `--retired-key <file name>`, never as a
 * variable.
 */
describe("which public key the carry trusts (#1231)", () => {
  const own = () => pair(OLDER);
  const fails = (env, ...mentions) => {
    const r = carry({ routes: world(own()), env });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBe(0);
    expect(r.final).toBeNull();
    for (const text of mentions) expect(output(r.prepare)).toContain(text);
    expect(r.hasPrevious()).toBe(false);
    expectNoToken(r.prepare);
    return r;
  };

  it("no longer reads or passes COSIGN_PUBLIC_KEY itself: the key rule is a helper it sources", () => {
    expect(readFileSync(script, "utf8")).not.toContain("COSIGN_PUBLIC_KEY");
  });

  it("refuses COSIGN_PUBLIC_KEY whenever it is set, even empty, pointing at docs/releasing.md", () => {
    for (const value of [PUBLIC_KEY, ""]) {
      fails({ COSIGN_PUBLIC_KEY: value }, "docs/releasing.md", "do not create any COSIGN_* variables");
    }
  });

  it("refuses ORBIT_REHEARSAL_PUBLIC_KEY without ORBIT_PUBLISH_REHEARSAL=true, naming both", () => {
    for (const flag of [undefined, "false", "1", ""]) {
      fails({ ORBIT_PUBLISH_REHEARSAL: flag }, "ORBIT_REHEARSAL_PUBLIC_KEY", "ORBIT_PUBLISH_REHEARSAL");
    }
  });

  it("refuses the rehearsal pair in a push pipeline, naming the flag", () => {
    fails({ CI_PIPELINE_SOURCE: "push" }, "ORBIT_PUBLISH_REHEARSAL");
  });

  // Amendment 2, F: the rehearsal key is honoured in a merge request pipeline only.
  it("refuses the rehearsal pair in every other pipeline too: unset or empty source, schedule, web, api", () => {
    for (const source of [undefined, "", "schedule", "web", "api"]) {
      fails({ CI_PIPELINE_SOURCE: source }, "ORBIT_PUBLISH_REHEARSAL");
    }
  });

  it("accepts the rehearsal pair in a merge request pipeline", () => {
    const r = carry({ routes: world(own()), env: { CI_PIPELINE_SOURCE: "merge_request_event" } });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
  });

  it("still takes a retired key from cosign-retired/ beside the rehearsal key (the verifier is asked with --retired-key)", () => {
    const signed = pairSignedBy(RETIRED_KEY, OLDER);
    const r = carry({ routes: world(signed), env: trustRoot([[RETIRED_NAME, RETIRED_KEY.publicKey]]) });
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(output(r.prepare)).toContain(RETIRED_NAME);
  });
});

describe("artifact expiry: records are retained, and a lost predecessor has a recorded break-glass (#1607 note 48548, item 2)", () => {
  // The same by-indentation cut as the record_image checks above: a job's block
  // from its key to the next top-level key, comment lines dropped.
  const ci = readFileSync(join(repoRoot, ".gitlab-ci.yml"), "utf8").split("\n");
  const jobText = (name) => {
    const start = ci.findIndex((line) => line === `${name}:`);
    expect(start, `job ${name} exists`).toBeGreaterThanOrEqual(0);
    const end = ci.findIndex((line, i) => i > start && /^[A-Za-z_.]/.test(line));
    return ci
      .slice(start, end === -1 ? undefined : end)
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
  };

  it.each(["record_image", "sign_evidence"])("%s keeps its artifacts: expire_in is never, and is declared once", (name) => {
    const lines = jobText(name)
      .split("\n")
      .filter((line) => /^\s+expire_in:/.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\s+expire_in:\s*["']?never["']?\s*$/);
  });

  describe("a 404 on the predecessor's pair when the job has expired", () => {
    const EXPIRY = "2026-08-30T10:11:12.345Z";
    const expiringWorld = (own) => ({
      ...world(own),
      ...listing([{ ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: EXPIRY }]),
      [pipelineKey(PIPE)]: jsonBody([
        job(SIGN + 1, "build_image", { pipeline: PIPE }),
        { ...job(SIGN, "sign_evidence", { pipeline: PIPE }), artifacts_expire_at: EXPIRY },
        { ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: EXPIRY },
      ]),
    });

    it.each([
      ["manifest", artifactKey(REC, MANIFEST)],
      ["signature", artifactKey(SIGN, SIG)],
    ])("on the %s names the expiry date and says the artifacts have expired, and names the break-glass file", (_what, key) => {
      const r = carry({ routes: without(expiringWorld(pair(OLDER)), key) });
      expectPrepareFailure(r, /expired/i);
      expect(output(r.prepare)).toContain("2026-08-30");
      expect(output(r.prepare)).toContain("carry-accepted-gap");
    });
  });

  describe("scripts/ci/carry-accepted-gap, the committed break-glass file", () => {
    const REASON = "key rotated, the predecessor's artifacts expired";
    const noManifest = (own = pair(OLDER)) => without(world(own), artifactKey(REC, MANIFEST));
    const noSignature = (own = pair(OLDER)) => without(world(own), artifactKey(SIGN, SIG));
    const wrongSignature = () => world({ body: manifest(OLDER), sig: signManifest(manifest(THIRD)) });
    const STALE = /stale/i;
    const ACCEPTED = /gap accepted/i;

    it.each([
      ["a 404 on its manifest", noManifest],
      ["a 404 on its signature", noSignature],
      ["a verification failure", wrongSignature],
    ])("a matching line passes --prepare after %s: logs the acceptance, carries nothing, and the digest call saves nothing", (_failure, routes) => {
      const gap = ["# the break-glass entries", "", `main ${REC} ${REASON}`, ""].join("\n");
      const r = carry({ routes: routes(), gap });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(output(r.prepare)).toContain(`gap accepted for record_image job ${REC} on main (${REASON})`);
      expect(r.final).not.toBeNull();
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
      expect(r.previousFiles()).toEqual([]);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.prepare);
      expectNoToken(r.final);
    });

    it.each([
      ["another job id", `main ${REC + 1} ${REASON}`, STALE],
      ["another ref", `release/9 ${REC} ${REASON}`, STALE],
    ])("a line for %s is logged as stale and ignored: the 404 still fails --prepare", (_what, line, logged) => {
      const r = carry({ routes: noManifest(), gap: `${line}\n` });
      expectPrepareFailure(r, /record_image/);
      expect(output(r.prepare)).toMatch(logged);
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
    });

    it.each([
      ["a 500 on the manifest", () => ({ ...world(pair(OLDER)), [artifactKey(REC, MANIFEST)]: { status: 500, body: '{"message":"500"}' } }), /500/],
      ["a 500 on the signature", () => ({ ...world(pair(OLDER)), [artifactKey(SIGN, SIG)]: { status: 500, body: '{"message":"500"}' } }), /500/],
      [
        "a missing sign_evidence",
        () => ({
          ...world(pair(OLDER)),
          [pipelineKey(PIPE)]: jsonBody([job(503, "build_image", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]),
        }),
        /sign_evidence/,
      ],
    ])("a matching line does not excuse %s: --prepare still fails", (_what, routes, cause) => {
      const r = carry({ routes: routes(), gap: `main ${REC} ${REASON}\n` });
      expectPrepareFailure(r, cause);
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
    });

    // "Naming it": the offending line's text, or its line number (the note does not say which).
    it.each([
      ["a job id that is not a number", "main abc not-a-job-id", "not-a-job-id"],
      ["a line with one field", "lonelyfield", "lonelyfield"],
    ])("a malformed line (%s) fails --prepare, naming it, even beside a matching line", (_what, bad, token) => {
      const gap = [`main ${REC} ${REASON}`, bad, ""].join("\n");
      const r = carry({ routes: noManifest(), gap });
      expectPrepareFailure(r, new RegExp(`${token}|line 2`));
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
    });
  });
});

describe("sign_evidence still running: a bounded wait on an in-flight dependency (#1607 note 48548, item 3)", () => {
  const IN_FLIGHT = ["created", "pending", "running", "preparing", "waiting_for_resource", "scheduled"];
  const evidenceJobs = (status) => [
    job(SIGN + 1, "build_image", { pipeline: PIPE }),
    job(SIGN, "sign_evidence", { pipeline: PIPE, status }),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  const pipelineRequests = (r) => r.requestedUrls().filter((url) => url.split("?")[0] === `${API}${pipelineKey(PIPE)}`);
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };

  it.each(IN_FLIGHT)("a sign_evidence that is %s and then succeeds: the carry waits, then carries normally", (status) => {
    const own = pair(OLDER);
    const routes = {
      ...world(own),
      [pipelineKey(PIPE)]: { sequence: [jsonBody(evidenceJobs(status)), jsonBody(evidenceJobs(status)), jsonBody(evidenceJobs("success"))] },
    };
    const r = carry({ routes, env: polling });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(pipelineRequests(r)).toHaveLength(3);
    for (const url of pipelineRequests(r)) expect(new URL(url).searchParams.getAll("scope[]")).toEqual([]);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
  });

  it("waits ORBIT_CARRY_POLL_SECONDS between polls: one sleep of that length per poll that finds the job in flight, none after the last", () => {
    // A sleep on PATH that records its arguments and returns at once (no wall-clock timing).
    const sleepLog = join(mkdtempSync(join(tmpdir(), "carry-sleeps-")), "sleeps.log");
    const sleepShim = '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\n';
    const routes = {
      ...world(pair(OLDER)),
      [pipelineKey(PIPE)]: { sequence: [jsonBody(evidenceJobs("running")), jsonBody(evidenceJobs("pending")), jsonBody(evidenceJobs("success"))] },
    };
    const r = carry({ routes, shims: { sleep: sleepShim }, env: { ORBIT_CARRY_POLL_SECONDS: "7", SLEEP_LOG: sleepLog } });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(pipelineRequests(r)).toHaveLength(3);
    expect(readFileSync(sleepLog, "utf8").trim().split("\n")).toEqual(["7", "7"]);
    rmSync(join(sleepLog, ".."), { recursive: true, force: true });
  });

  it.each(IN_FLIGHT)("a sign_evidence that stays %s past the poll cap fails, saying it is still running and to run this job again", (status) => {
    const routes = { ...world(pair(OLDER)), [pipelineKey(PIPE)]: jsonBody(evidenceJobs(status)) };
    const r = carry({ routes, env: polling });
    expectPrepareFailure(r, /still running/i);
    expect(output(r.prepare)).toMatch(/run this job again/i);
    expect(output(r.prepare)).toContain(String(PIPE));
    // 20 polls: the note says "for 20 polls"; whether the first look counts as one is not stated, so 20 or 21 requests.
    expect(pipelineRequests(r).length).toBeGreaterThanOrEqual(20);
    expect(pipelineRequests(r).length).toBeLessThanOrEqual(21);
  });

  // Changed by #1607 note 48805, item 2: a final failed, canceled or skipped sign_evidence is no longer a failure to retry: the
  // build was never signed, so it is not a release and the carry skips it (see "a build whose signing finally failed is not a release").
  it.each(["failed", "canceled", "skipped"])("a sign_evidence that is %s is not waited for: --prepare passes at once, and never says to retry or that it is still running", (status) => {
    const routes = { ...world(pair(OLDER)), [pipelineKey(PIPE)]: jsonBody(evidenceJobs(status)) };
    const r = carry({ routes, env: polling });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).not.toMatch(/still running/i);
    expect(output(r.prepare)).not.toMatch(/retry its sign_evidence job/i);
    expect(pipelineRequests(r)).toHaveLength(1);
  });
});

describe("--max-filesize on every curl call (#1607 note 48548, Lows)", () => {
  const limitOf = (argv) => {
    const at = argv.findIndex((arg) => arg === "--max-filesize" || arg.startsWith("--max-filesize="));
    if (at < 0) return null;
    return argv[at].includes("=") ? argv[at].split("=")[1] : argv[at + 1];
  };

  it("every curl call of a full rebuild carry (listings, manifest, signature, carried pair) passes a positive --max-filesize", () => {
    const r = carry({ routes: world(pair(CURRENT), pair(OLDER)) }, CURRENT);
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    expect(r.calls().length).toBeGreaterThanOrEqual(6);
    for (const argv of r.calls()) {
      const limit = limitOf(argv);
      expect(limit, `--max-filesize in: curl ${argv.filter((arg) => arg.startsWith(API)).join(" ")}`).not.toBeNull();
      expect(limit).toMatch(/^[1-9][0-9]*[KkMmGg]?$/);
    }
  });

  it.each([
    ["the job listing", listingKey(1)],
    ["the pipeline's job listing", pipelineKey(PIPE)],
    ["the predecessor's manifest", artifactKey(REC, MANIFEST)],
    ["the signature", artifactKey(SIGN, SIG)],
    ["the carried manifest", artifactKey(REC, `previous/${MANIFEST}`)],
  ])("an answer larger than the limit (curl exit 63) for %s fails the carry, naming the URL", (_what, key) => {
    const routes = world(pair(OLDER), pair(THIRD));
    const r = carry({ routes: { ...routes, [key]: { ...routes[key], oversize: true } } });
    expectPrepareFailure(r, /FAILED: GET \S+ answered more than the \d+M size limit \(curl exit status 63\), so the answer is not read/);
    expect(output(r.prepare)).toContain(`${API}${key.split("#")[0]}`);
  });
});

/*
 * #1607 note 48718, the five Lows from the inline review of a7cf6709:
 *  1. a gap line excuses only the predecessor's own pair (a 404 on it, or a
 *     failure to verify it), never the carried previous/ pair;
 *  2. "does not verify" (the verifier ran and rejected the signature) is told
 *     apart from a tooling failure (cosign cannot be downloaded or run, openssl
 *     is missing): a tooling failure always fails, names the tool, and no gap
 *     line excuses it;
 *  3. a chunked answer (no length header, so --max-filesize cannot see it) is
 *     bounded by the bytes actually read;
 *  4. a 404 with artifacts_expire_at null says the artifacts are gone and points
 *     at scripts/ci/carry-accepted-gap, as the expired case does;
 *  5. ADR-0031 carries a dated note that record_image and sign_evidence keep
 *     artifacts with no expiry; ORBIT_CARRY_POLL_SECONDS is capped at 60 and a
 *     non-number is rejected.
 */
// Changed by #1607 note 48805, item 1: a failing carried pair no longer fails --prepare, with or without a gap line
// (it is judged at the point of use). 48718 item 1 stands: a gap line is never what excuses it, so none is logged.
describe("a gap line excuses only the predecessor's own pair (#1607 note 48718, Low 1; note 48805, item 1)", () => {
  const REASON = "key rotated, the predecessor's artifacts expired";
  const gap = `main ${REC} ${REASON}\n`;
  const ACCEPTED = /gap accepted/i;

  it.each([
    ["the verifier rejects it", () => ({ env: { STUB_COSIGN_REJECT_MATCH: OLDER }, routes: world(pair(CURRENT), pair(OLDER)) })],
    [
      "its signature is not a signature over it",
      () => ({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signManifest(manifest(THIRD)) }) }),
    ],
  ])("a carried pair that fails verification (%s) passes --prepare with a matching gap line, no gap is logged, and the predecessor's pair is saved", (_how, options) => {
    const own = pair(CURRENT);
    // Not a rebuild: the published digest is a new one, so the predecessor's own pair is the pick.
    const r = carry({ ...options(), gap }, THIRD);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).not.toMatch(ACCEPTED);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(output(r.final)).not.toMatch(ACCEPTED);
    expect(savedPair(r)).toEqual(own);
    // The predecessor's own pair verified, and so was the carried one (whose verdict is what was recorded).
    expect(r.verifications().length).toBeGreaterThanOrEqual(2);
  });
});

describe("a verifier rejection is told apart from a tooling failure (#1607 note 48718, Low 2)", () => {
  const REASON = "key rotated, the predecessor's artifacts expired";
  const gap = `main ${REC} ${REASON}\n`;
  const ACCEPTED = /gap accepted/i;
  const cosignCache = join(keyDir, "cosign-cache");
  mkdirSync(cosignCache, { recursive: true });

  it("a verifier that rejects the signature, with a matching gap line, is excused: a first release, nothing carried", () => {
    const r = carry({ routes: world(pair(OLDER)), env: { STUB_COSIGN_REJECT: "1" }, gap });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toMatch(ACCEPTED);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.verifications().length).toBeGreaterThanOrEqual(1);
  });

  // Each case: how the tool fails, the tool the message must name, and proof
  // that the scenario is the one meant (the failing step really was reached).
  const TOOL_FAILURES = [
    [
      "cosign cannot be downloaded",
      { env: { ORBIT_COSIGN: "", ORBIT_COSIGN_DIR: cosignCache }, without: ["cosign"] },
      /cosign/i,
      (r) => expect(r.calls().some((argv) => argv.some((arg) => arg.includes("sigstore/cosign")))).toBe(true),
    ],
    [
      "openssl is missing",
      { without: ["openssl"] },
      /openssl/i,
      // cosign accepted; it is openssl that could not run.
      (r) => expect(r.verifications().length).toBeGreaterThanOrEqual(1),
    ],
    ["cosign fails as a tool, with no verdict", { env: { STUB_COSIGN_TOOL_FAIL: "1" } }, /cosign/i, (r) => expect(r.verifications().length).toBeGreaterThanOrEqual(1)],
  ];

  it.each(TOOL_FAILURES.flatMap(([what, options, tool, proof]) => [true, false].map((withGap) => [what, withGap, options, tool, proof])))(
    "%s (matching gap line: %s): --prepare fails naming the tool, never as 'does not verify', and the gap line does not excuse it",
    (_what, withGap, options, tool, proof) => {
      const r = carry({ routes: world(pair(OLDER)), ...options, env: { ...options.env }, ...(withGap ? { gap } : {}) });
      expectPrepareFailure(r, tool);
      expect(output(r.prepare)).not.toMatch(/does not verify/i);
      expect(output(r.prepare)).not.toMatch(ACCEPTED);
      proof(r);
    },
  );
});

describe("a chunked answer is bounded by the bytes read (#1607 note 48718, Low 3)", () => {
  const LIMIT = 1024 * 1024;
  // Valid content padded to an exact size, so the size is the only thing wrong with it.
  const padded = (text, size, fill = " ") => text + fill.repeat(size - Buffer.byteLength(text));
  const bigPair = (digest, size) => {
    const body = padded(manifest(digest), size);
    return { body, sig: signManifest(body) };
  };
  // A route with no length header: the stub sends it whole, whatever --max-filesize says.
  const chunked = (body) => ({ chunked: true, body });
  const limitMessage = /size limit|limit|more than|too (large|big)|exceed/i;

  it("a manifest of one byte over the limit, sent with no length header, fails the carry, naming the URL", () => {
    const own = bigPair(OLDER, LIMIT + 1);
    const routes = { ...world(own), [artifactKey(REC, MANIFEST)]: chunked(own.body) };
    const r = carry({ routes });
    expectPrepareFailure(r, limitMessage);
    expect(output(r.prepare)).toContain(`${API}${artifactKey(REC, MANIFEST)}`);
  });

  it("a signature over the limit, sent with no length header, fails the carry, naming the URL", () => {
    const own = pair(OLDER);
    const routes = { ...world(own), [artifactKey(SIGN, SIG)]: chunked(padded(own.sig, LIMIT + 1, "\n")) };
    const r = carry({ routes });
    expectPrepareFailure(r, limitMessage);
    expect(output(r.prepare)).toContain(`${API}${artifactKey(SIGN, SIG)}`);
  });

  it("a carried manifest over the limit, sent with no length header, fails the carry, naming the URL", () => {
    const carried = bigPair(THIRD, LIMIT + 1);
    const routes = { ...world(pair(OLDER), carried), [artifactKey(REC, `previous/${MANIFEST}`)]: chunked(carried.body) };
    const r = carry({ routes });
    expectPrepareFailure(r, limitMessage);
    expect(output(r.prepare)).toContain(`${API}${artifactKey(REC, `previous/${MANIFEST}`)}`);
  });

  it("a chunked manifest of exactly the limit is read whole and carried byte-for-byte (the cap is limit + 1, not limit)", () => {
    const own = bigPair(OLDER, LIMIT);
    expect(Buffer.byteLength(own.body)).toBe(LIMIT);
    const routes = { ...world(own), [artifactKey(REC, MANIFEST)]: chunked(own.body) };
    const r = carry({ routes });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
  });
});

describe("a 404 with artifacts_expire_at null says the artifacts are gone (#1607 note 48718, Low 4)", () => {
  const goneWorld = (own) => ({
    ...world(own),
    ...listing([{ ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: null }]),
    [pipelineKey(PIPE)]: jsonBody([
      job(SIGN + 1, "build_image", { pipeline: PIPE }),
      { ...job(SIGN, "sign_evidence", { pipeline: PIPE }), artifacts_expire_at: null },
      { ...job(REC, "record_image", { pipeline: PIPE }), artifacts_expire_at: null },
    ]),
  });

  it.each([
    ["manifest", artifactKey(REC, MANIFEST)],
    ["signature", artifactKey(SIGN, SIG)],
  ])("on the %s: says the artifacts are gone (deleted or never kept) and names scripts/ci/carry-accepted-gap and the line to add", (_what, key) => {
    const r = carry({ routes: without(goneWorld(pair(OLDER)), key) });
    expectPrepareFailure(r, /the job's artifacts are gone \(deleted, or never kept: the job listing gives no artifacts_expire_at\), so the build before this one is lost/);
    expect(output(r.prepare)).toContain("carry-accepted-gap");
    expect(output(r.prepare)).toContain(`main ${REC} `);
  });
});

describe("ORBIT_CARRY_POLL_SECONDS is capped at 60 and must be a number (#1607 note 48718)", () => {
  it.each(["61", "100", "3600"])("%s is rejected, not clamped: --prepare fails naming the variable and the cap", (value) => {
    const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_POLL_SECONDS: value } });
    expectPrepareFailure(r, /ORBIT_CARRY_POLL_SECONDS/);
    expect(output(r.prepare)).toMatch(new RegExp(`FAILED: ORBIT_CARRY_POLL_SECONDS must be at most 60 seconds, not '${value}'`));
  });

  it.each(["abc", "1.5", "-5", "10s", "0x10"])("'%s' is not a number: --prepare fails naming the variable", (value) => {
    const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_POLL_SECONDS: value } });
    expectPrepareFailure(r, /ORBIT_CARRY_POLL_SECONDS/);
  });

  it.each(["0", "60"])("%s is within the cap and carries normally", (value) => {
    const own = pair(OLDER);
    const r = carry({ routes: world(own), env: { ORBIT_CARRY_POLL_SECONDS: value } });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
  });
});

describe("ADR-0031 records that the artifacts have no expiry (#1607 note 48718, Low 5)", () => {
  // The ADR is hard-wrapped and uses backticks for names: compare on one line of plain words.
  const adr = readFileSync(join(repoRoot, "docs", "adr", "0031-signed-launcher-shipped-with-orbit.md"), "utf8")
    .replace(/`/g, "")
    .replace(/\s+/g, " ");
  const NOTE = "record_image and sign_evidence keep artifacts with no expiry";

  it("has the note in at least two places", () => {
    expect(adr.split(NOTE).length - 1).toBeGreaterThanOrEqual(2);
  });

  it.each([
    ["§3 Build, beside 'Artifacts kept 90 days'", "Artifacts kept 90 days, like record_image's."],
    ["the implementation slices, beside the .sig '90 days'", "wired into sign_evidence, artifact .sig 90 days"],
  ])("%s: a dated 'since #1607' note follows the original text, which stays", (_where, anchor) => {
    const at = adr.indexOf(anchor);
    expect(at, `the original text '${anchor}' stays (a note, not a rewrite)`).toBeGreaterThanOrEqual(0);
    const after = adr.slice(at + anchor.length, at + anchor.length + 400);
    expect(after).toContain(NOTE);
    expect(after).toMatch(/since #1607/);
    expect(after).toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

/*
 * The carry retries in the script, one fresh buffer per attempt (#1607 note
 * 48797). curl's own --retry cannot rewind stdout, so a 5xx followed by a 200
 * gave the failed body, the good one and the status in one stream. The script
 * now makes at most 3 attempts per call (1 plus 2 retries), each into a fresh,
 * emptied buffer through the same byte cap, and retries only a transport error
 * (a curl exit other than 0 or the cap's own 63) or an HTTP 408, 429 or 5xx,
 * pausing ORBIT_CARRY_RETRY_SECONDS (default 2, digits only, at most 30)
 * between attempts. Any other status, or the byte cap, is final at once; only
 * the last attempt's body and status are used. After the last attempt the
 * failure names the status or the curl exit, the URL and "after 3 attempts".
 *
 * The curl stub serves { sequence: [...] } routes (the nth request gets the nth
 * entry) and ignores --retry, so a retry in these tests can only be the
 * script's own loop; r.routeCalls(key) counts the calls a route got.
 */
describe("the carry retries in the script with a fresh buffer each attempt (#1607 note 48797)", () => {
  const retrying = { ORBIT_CARRY_RETRY_SECONDS: "0" };
  const LIMIT = 1024 * 1024;
  // A busy answer longer than any good body it precedes, so a buffer that is not emptied shows.
  const busy = (status = 503) => ({ status, body: `<html>${"the gateway is busy, ".repeat(400)}</html>` });
  const own = pair(OLDER);
  const carried = pair(THIRD);
  const fullWorld = world(own, carried);
  // Every call the carry makes, by route key: the retry applies to all of them.
  const TARGETS = [
    ["the job listing", listingKey(1)],
    ["the predecessor pipeline's job listing", pipelineKey(PIPE)],
    ["the predecessor's manifest", artifactKey(REC, MANIFEST)],
    ["the signature", artifactKey(SIGN, SIG)],
    ["the carried manifest", artifactKey(REC, `previous/${MANIFEST}`)],
    ["the carried signature", artifactKey(REC, `previous/${SIG}`)],
  ];
  const sequence = (key, ...answers) => ({ ...fullWorld, [key]: { sequence: answers } });
  const good = (key) => fullWorld[key];
  // The carry went through with the clean answers: both pairs were verified as served, the predecessor's is saved byte for byte.
  const expectCleanCarry = (r) => {
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(own.sig))).toBe(true);
    const verified = r.verifications();
    expect(verified).toHaveLength(2);
    expect(verified[0].manifest.equals(Buffer.from(own.body))).toBe(true);
    expect(verified[0].sig.equals(Buffer.from(own.sig))).toBe(true);
    expect(verified[1].manifest.equals(Buffer.from(carried.body))).toBe(true);
    expect(verified[1].sig.equals(Buffer.from(carried.sig))).toBe(true);
  };

  describe.each(TARGETS)("%s", (_what, key) => {
    it("a 503 then a 200: the carry uses the clean second answer", () => {
      const r = carry({ routes: sequence(key, busy(), good(key)), env: retrying });
      expectCleanCarry(r);
      expect(r.routeCalls(key)).toBe(2);
    });

    it("a transport error (curl exit 7) then a 200: retried the same way", () => {
      const r = carry({ routes: sequence(key, { transport: 7 }, good(key)), env: retrying });
      expectCleanCarry(r);
      expect(r.routeCalls(key)).toBe(2);
    });

    it("three failures in a row (503, 503, 503) fail, naming 503, the URL and 'after 3 attempts', with no fourth attempt", () => {
      const r = carry({ routes: sequence(key, busy(), busy(), busy(), good(key)), env: retrying });
      expectPrepareFailure(r, /after 3 attempts/);
      expect(output(r.prepare)).toMatch(/503/);
      expect(output(r.prepare)).toContain(`${API}${key.split("#")[0]}`);
      expect(r.routeCalls(key)).toBe(3);
    });

    it("three transport errors in a row fail, naming the curl exit, the URL and 'after 3 attempts'", () => {
      const r = carry({ routes: sequence(key, { transport: 7 }, { transport: 7 }, { transport: 7 }, good(key)), env: retrying });
      expectPrepareFailure(r, /after 3 attempts/);
      expect(output(r.prepare)).toMatch(/curl exit status 7/);
      expect(output(r.prepare)).toContain(`${API}${key.split("#")[0]}`);
      expect(r.routeCalls(key)).toBe(3);
    });
  });

  it("the answer of the last attempt is the one used: two failures of different kinds, then a 200, is the third attempt", () => {
    const key = artifactKey(REC, MANIFEST);
    const r = carry({ routes: sequence(key, busy(502), { transport: 7 }, good(key)), env: retrying });
    expectCleanCarry(r);
    expect(r.routeCalls(key)).toBe(3);
  });

  it("the last attempt's status is the one named: 503, 503, then a 404 on a by-job file is 'absent' (a gap), not 'after 3 attempts' of 503", () => {
    const key = artifactKey(SIGN, SIG);
    const r = carry({ routes: sequence(key, busy(), busy(), { status: 404, body: '{"message":"404 Not Found"}' }), env: retrying });
    expectPrepareFailure(r, /404/);
    expect(output(r.prepare)).not.toMatch(/after 3 attempts/);
    expect(r.routeCalls(key)).toBe(3);
  });

  it.each([408, 429, 500, 502, 504])("an HTTP %i is retried like a 503", (status) => {
    const key = artifactKey(REC, MANIFEST);
    const r = carry({ routes: sequence(key, busy(status), good(key)), env: retrying });
    expectCleanCarry(r);
    expect(r.routeCalls(key)).toBe(2);
  });

  it.each([6, 28, 35, 52, 56])("a transport error with curl exit %i is retried", (exit) => {
    const key = artifactKey(SIGN, SIG);
    const r = carry({ routes: sequence(key, { transport: exit }, good(key)), env: retrying });
    expectCleanCarry(r);
    expect(r.routeCalls(key)).toBe(2);
  });

  describe("an answer that is final at once is never retried: exactly one call", () => {
    const listingKeys = TARGETS.slice(0, 2);
    const artifactKeys = TARGETS.slice(2);

    describe.each(listingKeys)("%s", (_what, key) => {
      it.each([400, 401, 403, 404, 302])("an HTTP %i fails at once, naming the status", (status) => {
        const r = carry({ routes: sequence(key, { status, body: `{"message":"${status}"}` }, good(key)), env: retrying });
        expectPrepareFailure(r, new RegExp(`FAILED: GET \\S+ answered HTTP ${status}(?! after)\\b`));
        expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
        expect(r.routeCalls(key)).toBe(1);
      });
    });

    describe.each(artifactKeys)("%s", (_what, key) => {
      it.each([401, 403])("an HTTP %i fails at once, naming the status", (status) => {
        const r = carry({ routes: sequence(key, { status, body: `{"message":"${status}"}` }, good(key)), env: retrying });
        expectPrepareFailure(r, new RegExp(`FAILED: GET \\S+ answered HTTP ${status}(?! after)\\b`));
        expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
        expect(r.routeCalls(key)).toBe(1);
      });
    });

    it.each(artifactKeys.slice(0, 2))("a 404 on %s is 'absent' at once, never retried", (_what, key) => {
      const r = carry({ routes: sequence(key, { status: 404, body: '{"message":"404 Not Found"}' }, good(key)), env: retrying });
      expectPrepareFailure(r, /404/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a 404 on a carried file is 'absent' at once, never retried: the carry goes on without a carried pair", () => {
      const key = artifactKey(REC, `previous/${MANIFEST}`);
      const r = carry({ routes: sequence(key, { status: 404, body: '{"message":"404 Not Found"}' }, good(key)), env: retrying });
      // The carried signature exists with no carried manifest: a half pair, which is a verdict on the carried pair (#1607 note 48805,
      // item 1) and no longer fails --prepare, after exactly one call for the manifest.
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a body over --max-filesize (curl exit 63) fails at once as over the limit, never retried", () => {
      const key = artifactKey(REC, MANIFEST);
      const r = carry({ routes: sequence(key, { oversize: true }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).toContain(`${API}${key}`);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a job listing over --max-filesize fails at once as over the limit, never retried", () => {
      const key = listingKey(1);
      const r = carry({ routes: sequence(key, { oversize: true }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a chunked body over the byte cap (no length header) fails at once as over the limit, never retried", () => {
      const key = artifactKey(REC, MANIFEST);
      const text = manifest(OLDER);
      const r = carry({ routes: sequence(key, { chunked: true, body: text + " ".repeat(LIMIT + 1 - Buffer.byteLength(text)) }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).toContain(`${API}${key}`);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });

    it("a chunked signature over the byte cap fails at once as over the limit, never retried", () => {
      const key = artifactKey(SIGN, SIG);
      const r = carry({ routes: sequence(key, { chunked: true, body: own.sig + "\n".repeat(LIMIT + 1 - Buffer.byteLength(own.sig)) }, good(key)), env: retrying });
      expectPrepareFailure(r, /size limit/i);
      expect(output(r.prepare)).not.toMatch(/after \d+ attempts/);
      expect(r.routeCalls(key)).toBe(1);
    });
  });

  describe("the pause between attempts is ORBIT_CARRY_RETRY_SECONDS", () => {
    // A sleep on PATH that records its arguments and returns at once, so the test reads the configured
    // pause from the calls, not from a clock (a wall-clock bound fails under load, and the real
    // pauses cost seconds).
    const timedPrepare = (answers, seconds) => {
      const key = artifactKey(REC, MANIFEST);
      const logDir = mkdtempSync(join(tmpdir(), "carry-sleeps-"));
      const sleepLog = join(logDir, "sleeps.log");
      const sleepShim = '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\n';
      const s = start({
        routes: sequence(key, ...answers.map((a) => (a === "good" ? good(key) : a))),
        shims: { sleep: sleepShim },
        env: { ORBIT_CARRY_RETRY_SECONDS: seconds, SLEEP_LOG: sleepLog },
      });
      const result = s.invoke(["--prepare"]);
      const sleeps = existsSync(sleepLog) ? readFileSync(sleepLog, "utf8").trim().split("\n") : [];
      rmSync(logDir, { recursive: true, force: true });
      return { result, sleeps, calls: s.routeCalls(key) };
    };

    it("one retry waits the number of seconds set (1): the second attempt is not made at once", () => {
      const { result, sleeps, calls } = timedPrepare([busy(), "good"], "1");
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(calls).toBe(2);
      expect(sleeps).toEqual(["1"]);
    });

    it("two retries wait twice, between each pair of attempts and not after the last", () => {
      const { result, sleeps, calls } = timedPrepare([busy(), busy(), "good"], "1");
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(calls).toBe(3);
      expect(sleeps).toEqual(["1", "1"]);
    });
  });

  describe("ORBIT_CARRY_RETRY_SECONDS is digits only and at most 30", () => {
    it.each(["31", "100", "3600", "99999999999"])("%s is rejected, not clamped: --prepare fails naming the variable and the cap", (value) => {
      const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_RETRY_SECONDS: value } });
      expectPrepareFailure(r, /ORBIT_CARRY_RETRY_SECONDS/);
      expect(output(r.prepare)).toMatch(new RegExp(`FAILED: ORBIT_CARRY_RETRY_SECONDS must be at most 30 seconds, not '${value}'`));
    });

    it.each(["abc", "1.5", "-5", "10s", "0x10"])("'%s' is not a whole number: --prepare fails naming the variable", (value) => {
      const r = carry({ routes: world(pair(OLDER)), env: { ORBIT_CARRY_RETRY_SECONDS: value } });
      expectPrepareFailure(r, /ORBIT_CARRY_RETRY_SECONDS/);
    });

    it.each(["0", "2", "30"])("%s is within the cap and carries normally", (value) => {
      const r = carry({ routes: world(own), env: { ORBIT_CARRY_RETRY_SECONDS: value } });
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previous(MANIFEST).equals(Buffer.from(own.body))).toBe(true);
    });
  });

  it("curl is not asked to retry: no --retry on any call the carry makes", () => {
    const r = carry({ routes: world(own), env: retrying });
    expect(r.calls().length).toBeGreaterThan(0);
    for (const argv of r.calls()) expect(argv.filter((arg) => arg.startsWith("--retry"))).toEqual([]);
  });

  it("the carry script has no --retry in its code (comments aside)", () => {
    const code = readFileSync(script, "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/--retry/);
  });
});

describe("an empty signature and a verifier that fails without a verdict (#1607 note 48797, Lows)", () => {
  const gap = `main ${REC} key rotated, the predecessor's artifacts expired\n`;
  const ACCEPTED = /gap accepted/i;

  // An empty signature is the carry's own failure, found before the verifier runs.
  // Changed by #1607 note 48805, item 1: only the predecessor's own empty signature stays an error of --prepare. The
  // carried pair's empty signature is a bad carried pair, so a verdict (see "the carried pair is judged at the point of use").
  it.each([["the predecessor's signature", () => ({ ...world(pair(OLDER)), [artifactKey(SIGN, SIG)]: { body: "" } }), 0]])(
    "%s empty fails as its own error, never a verdict, with or without a matching gap line",
    (_what, routes, verified) => {
      for (const withGap of [false, true]) {
        const r = carry({ routes: routes(), ...(withGap ? { gap } : {}) });
        expectPrepareFailure(r, /empty/i);
        expect(output(r.prepare)).toContain(SIG);
        expect(output(r.prepare)).not.toMatch(/does not verify/i);
        expect(output(r.prepare)).not.toMatch(ACCEPTED);
        // The verifier never ran on it: no line of it in the output; cosign saw only the pairs before it.
        expect(output(r.prepare)).not.toContain("verify-release-manifest");
        expect(r.verifications()).toHaveLength(verified);
      }
    },
  );

  // A "full TMPDIR": the verifier's own mktemp (it runs without the job token) fails, so it exits 1 before cosign
  // runs and no cosign status is written. That is a tool failure, never "does not verify", and no gap line excuses it.
  const FULL_TMPDIR = {
    mktemp: `#!/usr/bin/env bash\nif [ -z "\${CI_JOB_TOKEN:-}" ]; then echo "mktemp: failed to create file: No space left on device" >&2; exit 1; fi\nexec "${spawnSync("bash", ["-c", "command -v mktemp"], { encoding: "utf8", ...processGuard() }).stdout.trim()}" "$@"\n`,
  };

  it.each([false, true])("a verifier exit 1 with no cosign status (matching gap line: %s) fails as a tool failure, not excused", (withGap) => {
    const r = carry({ routes: world(pair(OLDER)), shims: FULL_TMPDIR, ...(withGap ? { gap } : {}) });
    expectPrepareFailure(r, /tooling failure, not a verdict/i);
    expect(output(r.prepare)).not.toMatch(/does not verify/i);
    expect(output(r.prepare)).not.toMatch(ACCEPTED);
    // cosign never ran: the verifier failed before it.
    expect(r.verifications()).toEqual([]);
  });
});

describe("scripts/ci/carry-accepted-gap says what a line never excuses (#1607 note 48797, Low)", () => {
  it("its header says a line never excuses a carried previous/ pair or a tooling failure", () => {
    const header = readFileSync(join(repoRoot, "scripts", "ci", "carry-accepted-gap"), "utf8")
      .split("\n")
      .filter((line) => line.trim().startsWith("#"))
      .map((line) => line.replace(/^\s*#\s?/, ""))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(header).toMatch(/never[^.]*carried previous\/ pair[^.]*tooling failure/i);
  });
});

/*
 * #1607 note 48805, the ruling on the whole-branch review of 3f4e379e: two more
 * ways the carry stuck, and three Lows. The rule kept: a stuck release recovers
 * by an ordinary push, a job retry or waiting.
 *  1. The carried pair is judged at the point of use. --prepare records the
 *     verdict in $stage/carried-verdict ("ok", or the failure text); only a rebuild
 *     reads it, after the push.
 *  2. A build whose signing finally failed is not a release: the carry ships the
 *     build before it (its previous/ pair), or treats a build with none as a first release.
 *  3. The pagination end-of-list signal is cross-checked; .gitlab-ci.yml's comment on
 *     the previous/ artifact path is exact.
 */
const PUSH_NEW_COMMIT = "push a new commit; a retry of this commit cannot carry";
const GAP_REASON = "key rotated, the predecessor's artifacts expired";
const VERDICT_FILE = (work) => join(work, ".orbit-supply-chain", ".previous-stage", "carried-verdict");

describe("the carried pair is judged at the point of use (#1607 note 48805, item 1)", () => {
  const BAD_DIGEST = `SHA256:${"a1b2c3d4".repeat(8)}`;
  const carriedKey = (file) => artifactKey(REC, `previous/${file}`);
  // The predecessor (CURRENT, genuine) carried a bad pair of some kind. `cause` is what the verdict, and so the
  // rebuild's failure, must name.
  const BAD_CARRIED = [
    [
      "the verifier rejects it",
      () => ({ env: { STUB_COSIGN_REJECT_MATCH: OLDER }, routes: world(pair(CURRENT), pair(OLDER)) }),
      /the carried manifest does not verify against cosign\.pub \(its manifest and signature may come from different builds\)/,
      true,
    ],
    [
      "its signature is another build's",
      () => ({ routes: world(pair(CURRENT), { body: manifest(OLDER), sig: signManifest(manifest(THIRD)) }) }),
      /the carried manifest does not verify against cosign\.pub \(its manifest and signature may come from different builds\)/,
      true,
    ],
    ["its manifest has a malformed digest", () => ({ routes: world(pair(CURRENT), pair(BAD_DIGEST)) }), /the carried manifest has no readable image digest/, false],
    ["it is a manifest without a signature", () => ({ routes: without(world(pair(CURRENT), pair(OLDER)), carriedKey(SIG)) }), /job record_image \d+ carried a manifest \(previous\/orbit-release-manifest\.json\) but no carried signature \(previous\/orbit-release-manifest\.json\.sig\)/, false],
    ["it is a signature without a manifest", () => ({ routes: without(world(pair(CURRENT), pair(OLDER)), carriedKey(MANIFEST)) }), /job record_image \d+ carried a signature \(previous\/orbit-release-manifest\.json\.sig\) but no carried manifest \(previous\/orbit-release-manifest\.json\)/, false],
    ["its signature file is empty", () => ({ routes: { ...world(pair(CURRENT), pair(OLDER)), [carriedKey(SIG)]: { body: "" } } }), /the carried signature file orbit-release-manifest\.json\.sig is empty, so the carried manifest cannot be verified/, false],
  ];
  const verdictAfterPrepare = (options) => {
    const session = start(options);
    const prepared = session.invoke(["--prepare"]);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    return readFileSync(VERDICT_FILE(session.work), "utf8").trim();
  };

  describe.each(BAD_CARRIED)("a carried pair where %s", (_how, options, cause, verifierSawIt) => {
    it("passes --prepare, records that verdict in the stage, and a normal digest saves the predecessor's own pair byte-for-byte", () => {
      const own = pair(CURRENT);
      const r = carry(options(), THIRD);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(output(r.prepare)).not.toMatch(/gap accepted/i);
      expect(output(r.prepare)).not.toMatch(/FAILED/);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(savedPair(r)).toEqual(own);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.prepare);
      expectNoToken(r.final);
      // The carried pair was looked at in --prepare: the verifier saw it when it is a complete pair.
      if (verifierSawIt) expect(r.verifications()).toHaveLength(2);
      else expect(r.verifications()).toHaveLength(1);
    });

    it("the verdict file in the stage is not \"ok\" and names the cause", () => {
      const verdict = verdictAfterPrepare(options());
      expect(verdict).not.toBe("ok");
      expect(verdict).toMatch(cause);
    });

    it("a rebuild picks the carried pair: the digest call fails naming the verdict and 'push a new commit; a retry of this commit cannot carry', saving nothing", () => {
      const r = carry(options(), CURRENT);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expectFinalFailure(r, cause);
      expect(output(r.final)).toContain(PUSH_NEW_COMMIT);
    });

    it("a matching gap line changes neither: --prepare passes with no gap logged, a normal digest saves the predecessor's pair, a rebuild fails the same way", () => {
      const gap = `main ${REC} ${GAP_REASON}\n`;
      const normal = carry({ ...options(), gap }, THIRD);
      expect(normal.prepare.status, normal.prepare.stderr + normal.prepare.stdout).toBe(0);
      expect(output(normal.prepare)).not.toMatch(/gap accepted/i);
      expect(normal.final.status, normal.final.stderr + normal.final.stdout).toBe(0);
      expect(savedPair(normal)).toEqual(pair(CURRENT));
      const rebuild = carry({ ...options(), gap }, CURRENT);
      expect(rebuild.prepare.status, rebuild.prepare.stderr + rebuild.prepare.stdout).toBe(0);
      expect(output(rebuild.prepare)).not.toMatch(/gap accepted/i);
      expectFinalFailure(rebuild, cause);
      expect(output(rebuild.final)).toContain(PUSH_NEW_COMMIT);
    });
  });

  it("a good carried pair records the verdict \"ok\", and a rebuild carries it byte-for-byte as before", () => {
    const carried = pair(OLDER);
    expect(verdictAfterPrepare({ routes: world(pair(CURRENT), carried) })).toBe("ok");
    const r = carry({ routes: world(pair(CURRENT), carried) }, CURRENT);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(savedPair(r)).toEqual(carried);
  });

  it("the verdict is read only when the carried pair is picked: a rebuild of a bad pair does not fail a normal digest of the same stage", () => {
    const session = start({ env: { STUB_COSIGN_REJECT_MATCH: OLDER }, routes: world(pair(CURRENT), pair(OLDER)) });
    const prepared = session.invoke(["--prepare"]);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    const normal = session.invoke([THIRD]);
    expect(normal.status, normal.stderr + normal.stdout).toBe(0);
    expect(session.previous(MANIFEST).equals(Buffer.from(pair(CURRENT).body))).toBe(true);
  });

  it("a failure of the tooling on the carried pair is not a verdict: --prepare still fails naming cosign, with or without a gap line", () => {
    for (const withGap of [false, true]) {
      // Only the carried manifest makes the stub cosign fail as a tool; the predecessor's own pair verifies.
      const r = carry({
        env: { STUB_COSIGN_TOOL_FAIL_MATCH: OLDER },
        routes: world(pair(CURRENT), pair(OLDER)),
        ...(withGap ? { gap: `main ${REC} ${GAP_REASON}\n` } : {}),
      });
      expectPrepareFailure(r, /tooling failure, not a verdict/i);
      expect(output(r.prepare)).toMatch(/cosign/i);
      expect(output(r.prepare)).not.toContain(PUSH_NEW_COMMIT);
      expect(output(r.prepare)).not.toMatch(/gap accepted/i);
      // The predecessor's own pair verified first; it was the carried one that could not be checked.
      expect(r.verifications()).toHaveLength(2);
    }
  });
});

describe("a build whose signing finally failed is not a release: the carry skips it (#1607 note 48805, item 2)", () => {
  const FINAL_FAILURES = ["failed", "canceled", "skipped"];
  const NEVER_SIGNED = (status) => `record_image job ${REC} was never signed (sign_evidence ${status}): not a release, carrying the build before it`;
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const evidenceJobs = (...evidence) => [
    job(SIGN + 100, "build_image", { pipeline: PIPE }),
    ...evidence.map(([id, status]) => job(id, "sign_evidence", { pipeline: PIPE, status })),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  const pipelineRequests = (r) => r.requestedUrls().filter((url) => url.split("?")[0] === `${API}${pipelineKey(PIPE)}`);
  // Job REC recorded THIRD but was never signed: its signature is not on offer. `carried` is the pair REC itself carried (the build before it).
  const unsigned = (status, carried) => ({
    ...without(world(pair(THIRD), carried), artifactKey(SIGN, SIG)),
    [pipelineKey(PIPE)]: jsonBody(evidenceJobs([SIGN, status])),
  });

  it.each(FINAL_FAILURES)("sign_evidence %s with a carried pair: the carry logs the line and ships job REC's own previous/ pair byte-for-byte as the predecessor pair", (status) => {
    const carried = pair(OLDER);
    const r = carry({ routes: unsigned(status, carried), env: polling }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(NEVER_SIGNED(status));
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    expect(r.previous(MANIFEST).equals(Buffer.from(carried.body))).toBe(true);
    expect(r.previous(SIG).equals(Buffer.from(carried.sig))).toBe(true);
    // Fetched by job REC's id, verified; nothing of the unsigned build itself is verified or saved.
    expect(r.routeCalls(artifactKey(REC, `previous/${MANIFEST}`))).toBeGreaterThanOrEqual(1);
    expect(r.routeCalls(artifactKey(REC, `previous/${SIG}`))).toBeGreaterThanOrEqual(1);
    const seen = r.verifications();
    expect(seen).toHaveLength(1);
    expect(seen[0].manifest.equals(Buffer.from(carried.body))).toBe(true);
    expect(seen[0].sig.equals(Buffer.from(carried.sig))).toBe(true);
    // A final status is not waited for, never re-listed, and there is no signature to fetch.
    expect(pipelineRequests(r)).toHaveLength(1);
    expect(r.routeCalls(artifactKey(SIGN, SIG))).toBe(0);
    expect(output(r.prepare)).not.toMatch(/retry its sign_evidence job/i);
    expect(output(r.prepare)).not.toMatch(/gap accepted/i);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });

  it.each(FINAL_FAILURES)("sign_evidence %s and job REC has no previous/ pair: nothing before it was ever signed, so a first release, logged as such, nothing saved", (status) => {
    const r = carry({ routes: unsigned(status, undefined), env: polling }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(NEVER_SIGNED(status));
    expect(output(r.prepare)).toMatch(/first release, nothing carried/);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.previousFiles()).toEqual([]);
    expect(r.verifications()).toEqual([]);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });

  it("an in-flight sign_evidence still waits: running, then failed, is polled again and only then skipped", () => {
    const carried = pair(OLDER);
    const routes = {
      ...without(world(pair(THIRD), carried), artifactKey(SIGN, SIG)),
      [pipelineKey(PIPE)]: { sequence: [jsonBody(evidenceJobs([SIGN, "running"])), jsonBody(evidenceJobs([SIGN, "running"])), jsonBody(evidenceJobs([SIGN, "failed"]))] },
    };
    const r = carry({ routes, env: polling }, CURRENT);
    expect(pipelineRequests(r)).toHaveLength(3);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(NEVER_SIGNED("failed"));
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(savedPair(r)).toEqual(carried);
  });

  it("an in-flight sign_evidence that stays in flight still fails saying it is still running, and is not skipped", () => {
    const routes = { ...unsigned("running", pair(OLDER)) };
    const r = carry({ routes, env: polling });
    expectPrepareFailure(r, /still running/i);
    expect(output(r.prepare)).not.toContain("was never signed");
  });

  it("the newest sign_evidence counts: an older failed one beside a newer success carries the build normally, with no never-signed line", () => {
    const own = pair(OLDER);
    const routes = {
      ...world(own, undefined, { signId: SIGN + 10 }),
      [pipelineKey(PIPE)]: jsonBody(evidenceJobs([SIGN, "failed"], [SIGN + 10, "success"])),
    };
    const r = carry({ routes, env: polling }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).not.toContain("was never signed");
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(savedPair(r)).toEqual(own);
  });

  it("an absent sign_evidence job (none in the pipeline) still fails telling to retry it, and is not skipped", () => {
    const routes = {
      ...world(pair(THIRD), pair(OLDER)),
      [pipelineKey(PIPE)]: jsonBody([job(SIGN + 100, "build_image", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]),
    };
    for (const withGap of [false, true]) {
      const r = carry({ routes, env: polling, ...(withGap ? { gap: `main ${REC} ${GAP_REASON}\n` } : {}) });
      expectPrepareFailure(r, /retry its sign_evidence job, then run this job again/);
      expect(output(r.prepare)).not.toContain("was never signed");
      expect(output(r.prepare)).not.toMatch(/gap accepted/i);
    }
  });

  it("a gap line for job REC excuses the pair that stands in for it: the stand-in failing verification passes --prepare as an accepted gap, nothing carried", () => {
    const carried = pair(OLDER);
    const options = { routes: unsigned("failed", carried), env: { ...polling, STUB_COSIGN_REJECT_MATCH: OLDER } };
    const unexcused = carry(options, CURRENT);
    expectPrepareFailure(unexcused, /does not verify/i);
    const r = carry({ ...options, gap: `main ${REC} ${GAP_REASON}\n` }, CURRENT);
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toContain(`gap accepted for record_image job ${REC} on main (${GAP_REASON})`);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.tmpEntries()).toEqual([]);
  });

  it("an API error is never read as a never-signed build: a 500 on the pipeline's job list fails, with a matching gap line too", () => {
    const routes = { ...unsigned("failed", pair(OLDER)), [pipelineKey(PIPE)]: { status: 500, body: '{"message":"500"}' } };
    const r = carry({ routes, gap: `main ${REC} ${GAP_REASON}\n`, env: polling });
    expectPrepareFailure(r, /500/);
    expect(output(r.prepare)).not.toContain("was never signed");
    expect(output(r.prepare)).not.toMatch(/gap accepted/i);
  });
});

describe("the end of a list is cross-checked, never taken on trust (#1607 note 48805, item 3: pagination)", () => {
  const MISSING = /pagination headers missing, so the end of the list cannot be known: not a first release/;
  // An empty listing's only page, with the given headers (a null header is not sent).
  const onlyPage = (headers) => ({ [listingKey(1)]: { headers, body: "[]" } });
  const expectNotFirstRelease = (r) => {
    expectPrepareFailure(r, MISSING);
    expect(output(r.prepare)).not.toContain("first release, nothing carried");
    expect(r.requestedPaths().filter((path) => path.includes("/artifacts/"))).toEqual([]);
  };

  it.each([
    ["no X-Page", { "X-Page": null, "X-Total-Pages": "1", "X-Next-Page": "" }],
    ["an empty X-Page", { "X-Page": "", "X-Total-Pages": "1", "X-Next-Page": "" }],
    ["no X-Page and no other pagination header", { "X-Page": null, "X-Total-Pages": null, "X-Next-Page": null }],
    ["an X-Page that is not the page asked for", { "X-Page": "2", "X-Total-Pages": "2", "X-Next-Page": "" }],
  ])("a last page with %s fails, saying the end cannot be known, and never prints the first-release line", (_what, headers) => {
    expectNotFirstRelease(carry({ routes: onlyPage(headers) }));
  });

  it.each([
    ["no X-Next-Page header", { "X-Page": "1", "X-Total-Pages": "3", "X-Next-Page": null }],
    ["an empty X-Next-Page", { "X-Page": "1", "X-Total-Pages": "3", "X-Next-Page": "" }],
  ])("X-Total-Pages 3 on page 1 with %s fails the same way", (_what, headers) => {
    expectNotFirstRelease(carry({ routes: onlyPage(headers) }));
  });

  it("a page that holds the predecessor still fails when its X-Page is missing: every page is checked before it is read", () => {
    const routes = { ...world(pair(OLDER)), [listingKey(1)]: { headers: { "X-Page": null, "X-Next-Page": "" }, ...jsonBody([job(REC, "record_image", { pipeline: PIPE })]) } };
    const r = carry({ routes });
    expectPrepareFailure(r, /pagination headers missing/);
    expect(r.requestedPaths().filter((path) => path.includes("/artifacts/"))).toEqual([]);
  });

  it("the second page's X-Page is checked too: a page 2 that says it is page 1 fails", () => {
    const routes = listing([job(701, "lint", { pipeline: 7201 })], { headers: { "X-Page": "1", "X-Total-Pages": "2", "X-Next-Page": "" }, body: "[]" });
    const r = carry({ routes });
    expectNotFirstRelease(r);
    expect(r.listingUrls()).toHaveLength(2);
  });

  it("the predecessor pipeline's job list is checked the same way: no X-Page fails", () => {
    const routes = {
      ...world(pair(OLDER)),
      [pipelineKey(PIPE)]: { headers: { "X-Page": null }, ...jsonBody([job(SIGN, "sign_evidence", { pipeline: PIPE }), job(REC, "record_image", { pipeline: PIPE })]) },
    };
    const r = carry({ routes });
    expectPrepareFailure(r, /pagination headers missing/);
  });

  it.each([
    ["X-Page, X-Total-Pages 1 and no X-Next-Page", { "X-Page": "1", "X-Total-Pages": "1", "X-Next-Page": "" }],
    ["X-Page and an absent X-Next-Page, no X-Total-Pages", { "X-Page": "1", "X-Total-Pages": null, "X-Next-Page": null }],
    ["X-Page only", { "X-Page": "1", "X-Total-Pages": null, "X-Next-Page": "" }],
  ])("a genuine last page (%s) is still a first release when the list holds no match", (_what, headers) => {
    expectFirstRelease(carry({ routes: onlyPage(headers) }));
  });

  it("normal pages still work: 3 pages, each with X-Page and X-Total-Pages 3, the predecessor on the last", () => {
    const own = pair(OLDER);
    const routes = {
      ...world(own),
      ...listing([job(701, "lint", { pipeline: 7201 })], [job(702, "unit", { pipeline: 7201 })], [job(REC, "record_image", { pipeline: PIPE })]),
    };
    const r = carry({ routes });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.listingUrls()).toHaveLength(3);
    expect(savedPair(r)).toEqual(own);
  });
});

describe("the previous/ artifact comment in record_image says when it is absent (#1607 note 48805, item 3)", () => {
  const ci = readFileSync(join(repoRoot, ".gitlab-ci.yml"), "utf8").split("\n");
  const start = ci.findIndex((line) => line === "record_image:");
  const end = ci.findIndex((line, i) => i > start && /^[A-Za-z_.]/.test(line));
  const block = ci.slice(start, end === -1 ? undefined : end);
  // The comment lines directly above the `- .orbit-supply-chain/previous/` artifact path, as one line of text.
  const commentAbovePrevious = () => {
    const at = block.findIndex((line) => /^\s+-\s+\.orbit-supply-chain\/previous\/\s*$/.test(line));
    expect(at, "the previous/ artifact path is listed").toBeGreaterThan(0);
    const lines = [];
    for (let i = at - 1; i >= 0 && /^\s*#/.test(block[i]); i--) lines.unshift(block[i].replace(/^\s*#\s?/, ""));
    return lines.join(" ").replace(/\s+/g, " ");
  };

  it("names a first release, an accepted gap and a never-signed predecessor that carried nothing, and points at docs/releasing.md", () => {
    expect(commentAbovePrevious()).toContain(
      "absent on a ref's first release, after an accepted gap, and after a never-signed predecessor that carried nothing (docs/releasing.md)",
    );
  });

  it("no longer says it is absent only on a first release", () => {
    expect(commentAbovePrevious()).not.toMatch(/absent only/i);
  });
});

describe("docs/releasing.md says what the carried pair and a never-signed build do (#1607 note 48805, items 1 and 2)", () => {
  const docs = readFileSync(join(repoRoot, "docs", "releasing.md"), "utf8").replaceAll("`", "");
  const paragraphs = docs.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim());
  // A bullet of the failure list: from "- " to the next bullet or blank line.
  const bullets = docs
    .split("\n")
    .reduce((acc, line) => {
      if (line.startsWith("- ")) acc.push(line);
      else if (acc.length > 0 && /^\s+\S/.test(line)) acc[acc.length - 1] += ` ${line.trim()}`;
      return acc;
    }, [])
    .map((b) => b.replace(/\s+/g, " "));
  const paragraphWith = (needle) => {
    const found = paragraphs.find((p) => p.includes(needle));
    expect(found, `a paragraph containing "${needle}"`).toBeDefined();
    return found;
  };

  it("the key-rotation paragraph says a deleted key blocks only the next release's own predecessor pair (gap line) and never a carried pair, so a push is never blocked", () => {
    const p = paragraphWith("verifies a predecessor's pair against");
    expect(p).toMatch(/deleted key blocks only/i);
    expect(p).toMatch(/predecessor pair/i);
    expect(p).toContain("scripts/ci/carry-accepted-gap");
    expect(p).toMatch(/carried pair/i);
    expect(p).toMatch(/never blocks a push/i);
    expect(p).not.toMatch(/next release on each ref then fails verification/i);
  });

  it("the failure list has the rebuild line: a rebuild whose carried pair is bad fails after the push, saying to push a new commit", () => {
    const bullet = bullets.find((b) => b.includes(PUSH_NEW_COMMIT));
    expect(bullet, "a failure-list entry with the message").toBeDefined();
    expect(bullet).toMatch(/rebuild/i);
  });

  it("no longer says a carried pair fails --prepare or is excused by no line", () => {
    const flat = docs.replace(/\s+/g, " ");
    expect(flat).not.toMatch(/that pair fails even with a matching line/i);
    expect(flat).not.toMatch(/is never excused by a line: the build that carried it published a pair that no longer verifies/i);
  });

  it("the failure list says a build whose signing finally failed is not a release and the build before it is carried, not 'retry that job'", () => {
    const bullet = bullets.find((b) => /never signed/i.test(b));
    expect(bullet, "a failure-list entry on a never-signed build").toBeDefined();
    expect(bullet).toMatch(/sign_evidence/);
    expect(bullet).toMatch(/failed/i);
    expect(bullet).toMatch(/canceled/i);
    expect(bullet).toMatch(/skipped/i);
    expect(bullet).toMatch(/not a release/i);
    expect(bullet).toMatch(/carrying the build before it/i);
    expect(bullets.some((b) => /failed or was canceled: retry that job/i.test(b))).toBe(false);
    // The retry advice stays for an absent sign_evidence job.
    expect(bullets.some((b) => /no sign_evidence job at all: retry/i.test(b))).toBe(true);
  });

  it("the paragraph on where the signature comes from (the sign_evidence job of the same pipeline) says a never-signed build is skipped", () => {
    const p = paragraphWith("its signature from the sign_evidence job of the same pipeline");
    expect(p).toMatch(/never[- ]signed/i);
    expect(p).toMatch(/not a release/i);
  });
});

/*
 * #1607, the Lows of the inline review of 68a22ccb (spec 1607-r2b):
 *  1. A never-signed job N whose own artifacts are gone is not a first release: N's own manifest is fetched
 *     before a 404 on its previous/ pair is trusted, and a 404 there too is the absent-artifact path.
 *  2. A digest call that picks the carried pair, with carried files staged and no carried-verdict, fails.
 *  3. Pinned decisions: a half stand-in pair, a malformed X-Total-Pages, a sign_evidence status the carry
 *     does not treat as final.
 *  4. The comments and docs that name them.
 */
describe("a never-signed job whose own artifacts are gone is not a first release (#1607 review of 68a22ccb, item 1)", () => {
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const EXPIRY = "2026-08-30T10:11:12.345Z";
  const evidenceJobs = (status) => [
    job(SIGN + 100, "build_image", { pipeline: PIPE }),
    job(SIGN, "sign_evidence", { pipeline: PIPE, status }),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  // Job REC recorded THIRD and was never signed. `carried` is REC's own previous/ pair (or none).
  const unsigned = (status, carried, options = {}) => ({
    ...without(world(pair(THIRD), carried, options), artifactKey(SIGN, SIG)),
    [pipelineKey(PIPE)]: jsonBody(evidenceJobs(status)),
  });
  const gone = (status) =>
    without(unsigned(status, undefined), artifactKey(REC, MANIFEST));
  const GAP = `main ${REC} ${GAP_REASON}\n`;
  const ABSENT = new RegExp(
    `job record_image ${REC} has no [^ ]*${MANIFEST} artifact \\(HTTP 404`,
  );
  const NOT_FIRST = /first release/i;

  it.each(["failed", "canceled", "skipped"])(
    "sign_evidence %s, no previous/ pair and its own manifest 404 too: fails the absent-artifact way, naming the gap line, never a first release",
    (status) => {
      const r = carry({ routes: gone(status), env: polling });
      expectPrepareFailure(r, ABSENT);
      expect(output(r.prepare)).toContain("the build before this one is lost");
      expect(output(r.prepare)).toContain(
        `add the line 'main ${REC} <reason>' to scripts/ci/carry-accepted-gap`,
      );
      expect(output(r.prepare)).not.toMatch(NOT_FIRST);
    },
  );

  it("the same job, when the listing gives an artifacts_expire_at, says the artifacts expired, as for any predecessor", () => {
    const routes = {
      ...gone("failed"),
      ...listing([
        {
          ...job(REC, "record_image", { pipeline: PIPE }),
          artifacts_expire_at: EXPIRY,
        },
      ]),
    };
    const r = carry({ routes, env: polling });
    expectPrepareFailure(r, ABSENT);
    expect(output(r.prepare)).toMatch(/expired/i);
    expect(output(r.prepare)).toContain("2026-08-30");
    expect(output(r.prepare)).not.toMatch(NOT_FIRST);
  });

  it.each(["failed", "canceled", "skipped"])(
    "sign_evidence %s with every artifact of job REC gone and a matching gap line: an accepted gap, nothing carried, still not a first release",
    (status) => {
      const r = carry(
        { routes: gone(status), env: polling, gap: GAP },
        CURRENT,
      );
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(output(r.prepare)).toContain(
        `gap accepted for record_image job ${REC} on main (${GAP_REASON})`,
      );
      expect(output(r.prepare)).not.toContain(
        "nothing before it was ever signed",
      );
      expect(r.final).not.toBeNull();
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.hasPrevious()).toBe(false);
      expect(r.verifications()).toEqual([]);
      expect(r.tmpEntries()).toEqual([]);
      expectNoToken(r.prepare);
    },
  );

  it("a gap line for another job does not excuse it: logged as stale, the carry still fails", () => {
    const r = carry({
      routes: gone("failed"),
      env: polling,
      gap: `main ${REC + 1} ${GAP_REASON}\n`,
    });
    expectPrepareFailure(r, ABSENT);
    expect(output(r.prepare)).toMatch(/stale/i);
    expect(output(r.prepare)).not.toMatch(/gap accepted/i);
  });

  it("job REC's own manifest present and no previous/ pair is a first release: its manifest was fetched to know, and nothing is saved", () => {
    const r = carry(
      { routes: unsigned("failed", undefined), env: polling },
      CURRENT,
    );
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(output(r.prepare)).toMatch(
      /nothing before it was ever signed: first release, nothing carried/,
    );
    expect(r.routeCalls(artifactKey(REC, MANIFEST))).toBeGreaterThanOrEqual(1);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.hasPrevious()).toBe(false);
    expect(r.verifications()).toEqual([]);
    expect(r.tmpEntries()).toEqual([]);
  });

  it("a half stand-in pair (job REC's previous/ manifest or signature alone) is an absent artifact: a gap line excuses it, none fails", () => {
    const carried = pair(OLDER);
    for (const [missing, file] of [
      ["signature", SIG],
      ["manifest", MANIFEST],
    ]) {
      const routes = without(
        unsigned("failed", carried),
        artifactKey(REC, `previous/${file}`),
      );
      const cause = new RegExp(
        `job record_image ${REC} has no previous/${file.replaceAll(".", "\\.")} artifact \\(HTTP 404`,
      );
      const failed = carry({ routes, env: polling }, CURRENT);
      expectPrepareFailure(failed, cause);
      expect(output(failed.prepare), `${missing} missing`).not.toMatch(
        NOT_FIRST,
      );
      expect(output(failed.prepare)).toContain(
        "to scripts/ci/carry-accepted-gap",
      );
      const excused = carry({ routes, env: polling, gap: GAP }, CURRENT);
      expect(
        excused.prepare.status,
        `${missing} missing, with a gap line`,
      ).toBe(0);
      expect(output(excused.prepare)).toContain(
        `gap accepted for record_image job ${REC} on main (${GAP_REASON})`,
      );
      expect(excused.final).not.toBeNull();
      expect(excused.final.status, excused.final.stderr + excused.final.stdout).toBe(0);
      expect(excused.hasPrevious()).toBe(false);
      expect(excused.tmpEntries()).toEqual([]);
    }
  });
});

describe("a carried pair with no recorded verdict fails closed at the digest call (#1607 review of 68a22ccb, item 2)", () => {
  const stageDir = (work) =>
    join(work, ".orbit-supply-chain", ".previous-stage");
  // --prepare of a build whose predecessor (CURRENT) carried a good pair, then the verdict file removed from the stage.
  const stagedWithoutVerdict = () => {
    const session = start({ routes: world(pair(CURRENT), pair(OLDER)) });
    const prepared = session.invoke(["--prepare"]);
    expect(prepared.status, prepared.stderr + prepared.stdout).toBe(0);
    expect(existsSync(VERDICT_FILE(session.work))).toBe(true);
    expect(existsSync(join(stageDir(session.work), "carried", MANIFEST))).toBe(
      true,
    );
    expect(existsSync(join(stageDir(session.work), "carried", SIG))).toBe(true);
    rmSync(VERDICT_FILE(session.work));
    return session;
  };

  it("a rebuild that picks the carried pair, carried files staged and carried-verdict missing, fails as a bad verdict, saving nothing", () => {
    const session = stagedWithoutVerdict();
    const final = session.invoke([CURRENT]);
    expectFinalFailure(
      { prepare: { status: 0 }, final, result: final, ...session },
      /bad|verdict/i,
    );
    expect(output(final)).toContain(PUSH_NEW_COMMIT);
    expect(output(final)).not.toMatch(/saved to/);
  });

  it("a normal digest of the same stage is not a rebuild: it still saves the predecessor's own pair", () => {
    const session = stagedWithoutVerdict();
    const normal = session.invoke([THIRD]);
    expect(normal.status, normal.stderr + normal.stdout).toBe(0);
    expect(
      session.previous(MANIFEST).equals(Buffer.from(pair(CURRENT).body)),
    ).toBe(true);
    expect(session.previous(SIG).equals(Buffer.from(pair(CURRENT).sig))).toBe(
      true,
    );
  });
});

describe("X-Total-Pages that is not a usable number fails with the pagination message (#1607 review of 68a22ccb, item 3b)", () => {
  const MISSING =
    /pagination headers missing, so the end of the list cannot be known: not a first release/;
  const onlyPage = (total) => ({
    [listingKey(1)]: {
      headers: { "X-Page": "1", "X-Total-Pages": total, "X-Next-Page": "" },
      body: "[]",
    },
  });

  it.each([
    ["a word", "many"],
    ["an exponent", "1e3"],
    ["a decimal", "1.0"],
    ["more than 9 digits, though the value is 1", "0000000001"],
    ["more than 9 digits, a huge value", "12345678901234567890"],
  ])(
    "%s: fails, never a first release, and no artifact is fetched",
    (_what, total) => {
      const r = carry({ routes: onlyPage(total) });
      expectPrepareFailure(r, MISSING);
      expect(output(r.prepare)).toContain(total);
      expect(output(r.prepare)).not.toContain("first release, nothing carried");
      expect(
        r.requestedPaths().filter((path) => path.includes("/artifacts/")),
      ).toEqual([]);
    },
  );

  it("nine digits is still read as a number: a plain last page saying 000000001 is a first release", () => {
    expectFirstRelease(carry({ routes: onlyPage("000000001") }));
  });
});

describe("a sign_evidence status the carry does not treat as final keeps the retry failure (#1607 review of 68a22ccb, item 3c)", () => {
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const routesWith = (status) => ({
    ...world(pair(THIRD), pair(OLDER)),
    [pipelineKey(PIPE)]: jsonBody([
      job(SIGN + 100, "build_image", { pipeline: PIPE }),
      job(SIGN, "sign_evidence", { pipeline: PIPE, status }),
      job(REC, "record_image", { pipeline: PIPE }),
    ]),
  });

  it.each(["manual", "an-unknown-status"])(
    "a newest sign_evidence that is %s fails telling to retry it, is not skipped as never signed, and no gap line excuses it",
    (status) => {
      for (const withGap of [false, true]) {
        const r = carry({
          routes: routesWith(status),
          env: polling,
          ...(withGap ? { gap: `main ${REC} ${GAP_REASON}\n` } : {}),
        });
        expectPrepareFailure(
          r,
          /retry its sign_evidence job, then run this job again/,
        );
        expect(output(r.prepare)).toContain(`its newest is ${status}`);
        expect(output(r.prepare)).not.toContain("was never signed");
        expect(output(r.prepare)).not.toMatch(/gap accepted/i);
      }
    },
  );
});

describe("the comments and docs name the never-signed and bad-verdict cases (#1607 review of 68a22ccb, item 4)", () => {
  const read = (...parts) => readFileSync(join(repoRoot, ...parts), "utf8");
  const flat = (lines) => lines.join(" ").replace(/\s+/g, " ").trim();

  it("the record_image digest-call comment says a rebuild fails on a bad carried verdict", () => {
    const ci = read(".gitlab-ci.yml").split("\n");
    const startLine = ci.findIndex((line) => line === "record_image:");
    const at = ci.findIndex(
      (line, i) =>
        i > startLine &&
        /^\s+-\s+bash scripts\/ci\/carry-previous-release\.sh "\$published_digest"\s*$/.test(
          line,
        ),
    );
    expect(at, "the digest-call step of record_image").toBeGreaterThan(
      startLine,
    );
    const lines = [];
    for (let i = at - 1; i >= 0 && /^\s*#/.test(ci[i]); i--)
      lines.unshift(ci[i].replace(/^\s*#\s?/, ""));
    const comment = flat(lines);
    expect(comment).toMatch(/second half of the carry/i);
    expect(comment).toMatch(/rebuild/i);
    expect(comment).toMatch(/\bbad\b/i);
    expect(comment).toMatch(/carried/i);
    expect(comment).toMatch(/verdict/i);
  });

  it("the carry-accepted-gap Rule paragraph says the pair standing in for a never-signed job is excused too", () => {
    const lines = read("scripts", "ci", "carry-accepted-gap").split("\n");
    const at = lines.findIndex((line) => /^#\s*Rule:/.test(line));
    expect(at, "a Rule: paragraph").toBeGreaterThanOrEqual(0);
    const rule = [];
    for (let i = at; i < lines.length && /^#\s*\S/.test(lines[i]); i++)
      rule.push(lines[i].replace(/^#\s?/, ""));
    const paragraph = flat(rule);
    expect(paragraph).toMatch(/stand(?:s|ing)?[- ]in/i);
    expect(paragraph).toMatch(/never[- ]signed/i);
    expect(paragraph).toMatch(/previous\/ pair|pair/i);
  });

  it("the first-release paragraph in docs/releasing.md names the never-signed first-release path", () => {
    const docs = read("docs", "releasing.md").replaceAll("`", "");
    const p = docs
      .split(/\n\s*\n/)
      .map((para) => para.replace(/\s+/g, " ").trim())
      .find((para) =>
        para.includes("A ref's first release is recognised automatically"),
      );
    expect(p, "the first-release paragraph").toBeDefined();
    expect(p).toMatch(/never[- ]signed/i);
    expect(p).toMatch(/first release/i);
  });
});

/*
 * #1556 (spec: note 57044): previous/ also carries the two launcher archives,
 * orbit-launcher_linux_amd64.tar.gz and orbit-launcher_linux_arm64.tar.gz, both
 * or neither, each kept only when sha256 of its bytes equals the manifest's
 * .files["<name>"]. Normal: from the newest successful build_launcher job of the
 * predecessor's pipeline (.orbit-launcher-artifacts/<name>), checked against the
 * predecessor manifest. Rebuild: record_image job N's own
 * .orbit-supply-chain/previous/<name>, checked against the carried manifest, and
 * only when the carried pair's verdict is ok. Never-signed: N's previous/<name>,
 * checked against the stand-in manifest. Neither carried is never a failure: one
 * stderr line says why. Any non-404 answer, a transport error or the 64 MiB cap
 * fails as every call does.
 */
describe("the launcher archives are carried beside the manifest pair, both or neither (#1556)", () => {
  const AMD64 = "orbit-launcher_linux_amd64.tar.gz";
  const ARM64 = "orbit-launcher_linux_arm64.tar.gz";
  const ARCHIVES = [AMD64, ARM64];
  const LAUNCHER = 495;
  const ARCHIVE_CAP = 64 * 1024 * 1024;
  const polling = { ORBIT_CARRY_POLL_SECONDS: "0" };
  const sha = (buf) => `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  // Archive bytes with a NUL, a CR and bytes over 0x7f, so text handling would show.
  const archive = (tag, name) =>
    Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0xff]), Buffer.from(`${tag}:${name}`), Buffer.from([0x00, 0x0d, 0x0a, 0xfe, 0x80])]);
  const set = (tag) => ({ [AMD64]: archive(tag, AMD64), [ARM64]: archive(tag, ARM64) });
  const NORMAL = set("predecessor-build_launcher");
  const CARRIED = set("carried-previous");
  const OTHER = set("some-other-build");
  const filesOf = (archives) => Object.fromEntries(Object.entries(archives).map(([name, buf]) => [name, sha(buf)]));
  const archiveRoute = (buf) => ({ bodyBase64: buf.toString("base64"), headers: { "Content-Type": "application/octet-stream" } });
  const launcherKey = (jobId, name) => `/projects/${PROJECT}/jobs/${jobId}/artifacts/.orbit-launcher-artifacts/${name}`;
  const carriedArchiveKey = (name) => artifactKey(REC, `previous/${name}`);
  const servedAt = (keyOf, archives) => Object.fromEntries(Object.entries(archives).map(([name, buf]) => [keyOf(name), archiveRoute(buf)]));
  // A signed manifest whose files map holds the archives' digests (files null: no files key at all).
  const filesPair = (digest, files) => {
    const body = JSON.stringify(
      { image: { repository: "registry.example/ai/orbit", digest }, version: "1.4.0", ...(files === null ? {} : { files }) },
      null,
      2,
    );
    return { body, sig: signManifest(body) };
  };
  const pipelineJobs = (launchers, signStatus = "success") => [
    ...launchers,
    job(SIGN + 1, "build_image", { pipeline: PIPE }),
    job(SIGN, "sign_evidence", { pipeline: PIPE, status: signStatus }),
    job(REC, "record_image", { pipeline: PIPE }),
  ];
  const LAUNCHERS = [job(LAUNCHER, "build_launcher", { pipeline: PIPE })];
  // The predecessor pipeline's job list served in pages (the stub's "<path>#page=N" routes), each page a jobs array or a route.
  const listingPages = (...pages) =>
    Object.fromEntries(
      pages.map((page, i) => [
        `${pipelineKey(PIPE)}#page=${i + 1}`,
        {
          headers: { "X-Page": String(i + 1), "X-Total-Pages": String(pages.length), "X-Next-Page": i < pages.length - 1 ? String(i + 2) : "" },
          ...(Array.isArray(page) ? jsonBody(page) : page),
        },
      ]),
    );

  /*
   * Normal row: the predecessor REC recorded OLDER with files `files` (default:
   * NORMAL's digests); its pipeline's build_launcher jobs are `launchers`, and
   * `served` are the archive routes (default: NORMAL at LAUNCHER). `carried` is
   * REC's previous/ pair (none by default).
   */
  const normal = ({ files = filesOf(NORMAL), launchers = LAUNCHERS, served = servedAt((name) => launcherKey(LAUNCHER, name), NORMAL), carried } = {}) => {
    const own = filesPair(OLDER, files);
    return { own, routes: { ...world(own, carried), [pipelineKey(PIPE)]: jsonBody(pipelineJobs(launchers)), ...served } };
  };
  /*
   * Rebuild row: REC recorded CURRENT (the published digest) and carried a pair
   * of OLDER with CARRIED's digests; REC's previous/ archives are CARRIED, and
   * its pipeline's build_launcher holds NORMAL (what a normal build would take).
   */
  const rebuild = ({ carriedFiles = filesOf(CARRIED), carriedServed = servedAt(carriedArchiveKey, CARRIED) } = {}) => {
    const own = filesPair(CURRENT, filesOf(NORMAL));
    const carried = filesPair(OLDER, carriedFiles);
    return {
      own,
      carried,
      routes: {
        ...world(own, carried),
        [pipelineKey(PIPE)]: jsonBody(pipelineJobs(LAUNCHERS)),
        ...servedAt((name) => launcherKey(LAUNCHER, name), NORMAL),
        ...carriedServed,
      },
    };
  };
  /*
   * Never-signed row: REC recorded THIRD and its sign_evidence failed; its
   * previous/ pair (OLDER, CARRIED's digests) stands in, with CARRIED as its
   * previous/ archives. The unsigned build's own build_launcher holds OTHER.
   */
  const neverSigned = ({ carriedServed = servedAt(carriedArchiveKey, CARRIED) } = {}) => {
    const standIn = filesPair(OLDER, filesOf(CARRIED));
    return {
      standIn,
      routes: {
        ...without(world(filesPair(THIRD, filesOf(OTHER)), standIn), artifactKey(SIGN, SIG)),
        [pipelineKey(PIPE)]: jsonBody(pipelineJobs(LAUNCHERS, "failed")),
        ...servedAt((name) => launcherKey(LAUNCHER, name), OTHER),
        ...carriedServed,
      },
    };
  };

  const CARRYING = `carry-previous-release: carrying the launcher archives of record_image job ${REC} (sha256 matches the manifest)`;
  const NOT_CARRYING = new RegExp(
    `^carry-previous-release: not carrying the launcher archives of record_image job ${REC}: (.+); previous/ keeps the manifest and signature, and orbit-launcher falls back to build_launcher$`,
    "gm",
  );
  const notCarrying = (text) => [...text.matchAll(NOT_CARRYING)].map((m) => m[1]);
  const stdoutOf = (r) => `${r.prepare.stdout}${r.final ? r.final.stdout : ""}`;

  // Both archives carried: previous/ holds the pair `saved` and the archives `archives`, byte-for-byte, after the digest call.
  const expectCarried = (r, saved, archives) => {
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG, AMD64, ARM64].sort());
    expect(savedPair(r)).toEqual(saved);
    for (const name of ARCHIVES) expect(r.previous(name).equals(archives[name]), name).toBe(true);
    expect(stdoutOf(r)).toContain(CARRYING);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  };
  // Neither carried, and the job passes: previous/ holds the pair `saved` alone, and --prepare said why on stderr
  // in the given line, once, its cause matching each of `cause` (the archive it names, and which case it was).
  const expectNotCarried = (r, saved, cause) => {
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
    expect(r.final).not.toBeNull();
    expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
    expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
    expect(savedPair(r)).toEqual(saved);
    const causes = notCarrying(r.prepare.stderr);
    expect(causes, `the not-carrying line on --prepare's stderr:\n${r.prepare.stderr}`).toHaveLength(1);
    for (const re of cause) expect(causes[0]).toMatch(re);
    expect(notCarrying(r.prepare.stdout)).toEqual([]);
    expect(stdoutOf(r)).not.toContain(CARRYING);
    expect(r.tmpEntries()).toEqual([]);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  };
  const namesArchive = (name) => new RegExp(name.replaceAll(".", "\\."));
  const ANY_ARCHIVE = /orbit-launcher_linux_(amd64|arm64)\.tar\.gz/;

  describe("each row of the table: both archives carried and matching", () => {
    it("normal: the archives of the predecessor pipeline's build_launcher job, checked against the predecessor manifest, land in previous/ after the digest call", () => {
      const { own, routes } = normal();
      const r = carry({ routes });
      // --prepare saves nothing: the archives arrive with the pair, in the digest call's one rename.
      expectCarried(r, own, NORMAL);
      for (const name of ARCHIVES) expect(r.routeCalls(launcherKey(LAUNCHER, name)), name).toBe(1);
      expect(notCarrying(r.prepare.stderr)).toEqual([]);
    });

    it("normal, --prepare alone: the archives are fetched but nothing is saved under previous/", () => {
      const { routes } = normal();
      const r = run({ routes });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      for (const name of ARCHIVES) expect(r.routeCalls(launcherKey(LAUNCHER, name)), name).toBe(1);
      expect(r.hasPrevious()).toBe(false);
    });

    it("normal: the newest successful build_launcher job wins (highest id, every page of the pipeline's job list read); a newer failed one is skipped", () => {
      const own = filesPair(OLDER, filesOf(NORMAL));
      const routes = {
        ...without(world(own), pipelineKey(PIPE)),
        ...listingPages(
          [job(498, "build_launcher", { pipeline: PIPE, status: "failed" }), job(480, "build_launcher", { pipeline: PIPE }), ...pipelineJobs([])],
          [job(LAUNCHER, "build_launcher", { pipeline: PIPE }), job(470, "lint", { pipeline: PIPE })],
        ),
        ...servedAt((name) => launcherKey(498, name), OTHER),
        ...servedAt((name) => launcherKey(480, name), OTHER),
        ...servedAt((name) => launcherKey(LAUNCHER, name), NORMAL),
      };
      const r = carry({ routes });
      expectCarried(r, own, NORMAL);
      expect(r.requestedKeys().filter((key) => key.includes("/jobs/498/") || key.includes("/jobs/480/"))).toEqual([]);
    });

    it("rebuild: the carried pair's archives (record_image job N's own previous/), checked against the carried manifest, land in previous/ with the carried pair", () => {
      const { carried, routes } = rebuild();
      const r = carry({ routes }, CURRENT);
      expectCarried(r, carried, CARRIED);
      for (const name of ARCHIVES) expect(r.routeCalls(carriedArchiveKey(name)), name).toBe(1);
    });

    it("never-signed predecessor: record_image job N's own previous/ archives, checked against the stand-in manifest, land in previous/ with the stand-in pair", () => {
      const { standIn, routes } = neverSigned();
      const r = carry({ routes, env: polling }, CURRENT);
      expect(output(r.prepare)).toContain(`record_image job ${REC} was never signed`);
      expectCarried(r, standIn, CARRIED);
      for (const name of ARCHIVES) expect(r.routeCalls(carriedArchiveKey(name)), name).toBe(1);
    });
  });

  describe("neither archive carried: the job passes, previous/ keeps the pair, and --prepare says why on stderr", () => {
    it.each([
      ["no build_launcher job in the pipeline", []],
      ["only a failed and a canceled build_launcher job", [job(LAUNCHER, "build_launcher", { pipeline: PIPE, status: "failed" }), job(490, "build_launcher", { pipeline: PIPE, status: "canceled" })]],
    ])("no successful build_launcher job (%s)", (_label, launchers) => {
      const { own, routes } = normal({ launchers });
      const r = carry({ routes });
      expectNotCarried(r, own, [/build_launcher/]);
      expect(r.requestedKeys().filter((key) => key.includes("/.orbit-launcher-artifacts/"))).toEqual([]);
    });

    it.each(ARCHIVES)("a 404 on %s (the other one served and matching)", (name) => {
      const { own, routes } = normal();
      const r = carry({ routes: without(routes, launcherKey(LAUNCHER, name)) });
      expectNotCarried(r, own, [namesArchive(name), /404|absent|not found/i]);
    });

    it.each(ARCHIVES)("a mismatch on %s: its bytes are not the sha256 the manifest names (the other one matching)", (name) => {
      const { own, routes } = normal({ served: servedAt((n) => launcherKey(LAUNCHER, n), { ...NORMAL, [name]: OTHER[name] }) });
      const r = carry({ routes });
      expectNotCarried(r, own, [namesArchive(name), /match|differ/i]);
    });

    it.each(ARCHIVES)("a manifest with no files entry for %s (the other one listed and matching)", (name) => {
      const files = filesOf(NORMAL);
      delete files[name];
      const { own, routes } = normal({ files });
      const r = carry({ routes });
      expectNotCarried(r, own, [namesArchive(name), /manifest/i]);
    });

    it("a manifest with no files map at all", () => {
      // null, not undefined: undefined would take normal()'s default files map.
      const { own, routes } = normal({ files: null });
      const r = carry({ routes });
      expectNotCarried(r, own, [ANY_ARCHIVE, /manifest/i]);
    });

    it("one archive good and one bad: the good one is not carried alone, nor left anywhere", () => {
      const { own, routes } = normal({ served: servedAt((n) => launcherKey(LAUNCHER, n), { ...NORMAL, [ARM64]: OTHER[ARM64] }) });
      const r = carry({ routes });
      expectNotCarried(r, own, [namesArchive(ARM64)]);
      expect(r.previousFiles()).not.toContain(AMD64);
      const left = readdirSync(r.work, { recursive: true }).map(String).filter((p) => p.endsWith(AMD64));
      expect(left).toEqual([]);
    });

    it("rebuild: a 404 on a carried archive carries the carried pair alone, saying so", () => {
      const { carried, routes } = rebuild();
      const r = carry({ routes: without(routes, carriedArchiveKey(ARM64)) }, CURRENT);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(0);
      expect(r.final.status, r.final.stderr + r.final.stdout).toBe(0);
      expect(r.previousFiles()).toEqual([MANIFEST, SIG].sort());
      expect(savedPair(r)).toEqual(carried);
      const causes = notCarrying(r.prepare.stderr);
      expect(causes.filter((cause) => namesArchive(ARM64).test(cause))).toHaveLength(1);
    });

    it("never-signed: a mismatch on a stand-in archive carries the stand-in pair alone, saying so", () => {
      const { standIn, routes } = neverSigned({ carriedServed: servedAt(carriedArchiveKey, { ...CARRIED, [AMD64]: OTHER[AMD64] }) });
      const r = carry({ routes, env: polling }, CURRENT);
      expectNotCarried(r, standIn, [namesArchive(AMD64), /match|differ/i]);
    });
  });

  describe("rebuild: a carried pair whose verdict is not ok gets no archives", () => {
    it.each([
      ["the verifier rejects the carried pair", (routes) => routes, { STUB_COSIGN_REJECT_MATCH: OLDER }],
      ["the carried signature is absent", (routes) => without(routes, artifactKey(REC, `previous/${SIG}`)), {}],
    ])("%s: its archives are never fetched, while the predecessor's are", (_label, edit, env) => {
      const { routes } = rebuild();
      const r = run({ routes: edit(routes), env });
      expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
      for (const name of ARCHIVES) expect(r.routeCalls(carriedArchiveKey(name)), `previous/${name}`).toBe(0);
      for (const name of ARCHIVES) expect(r.routeCalls(launcherKey(LAUNCHER, name)), name).toBe(1);
      expect(r.hasPrevious()).toBe(false);
    });
  });

  describe("what still fails, as every call does today: FAILED, exit 1, nothing under previous/", () => {
    const ARCHIVE_URLS = [
      ["the build_launcher amd64 archive", launcherKey(LAUNCHER, AMD64)],
      ["the build_launcher arm64 archive", launcherKey(LAUNCHER, ARM64)],
      ["the carried amd64 archive", carriedArchiveKey(AMD64)],
      ["the carried arm64 archive", carriedArchiveKey(ARM64)],
    ];
    const expectFailed = (r, cause) => {
      expectPrepareFailure(r, cause);
      expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).toBe(1);
      expect(output(r.prepare)).toMatch(/FAILED/);
      expect(notCarrying(output(r.prepare))).toEqual([]);
    };

    describe.each(ARCHIVE_URLS)("%s", (_what, key) => {
      it.each(HTTP_FAILURES)("answering %s fails, naming the status and the URL", (_label, response, status) => {
        const { routes } = rebuild();
        const r = carry({ routes: { ...routes, [key]: response } }, CURRENT);
        expectFailed(r, status);
        expect(output(r.prepare)).toContain(`${API}${key}`);
      });

      it("an answer over the 64M cap (curl exit 63) fails, naming the URL", () => {
        const { routes } = rebuild();
        const r = carry({ routes: { ...routes, [key]: { ...routes[key], oversize: true } } }, CURRENT);
        expectFailed(r, /FAILED: GET \S+ answered more than the 64M size limit \(curl exit status 63\), so the answer is not read/);
        expect(output(r.prepare)).toContain(`${API}${key}`);
      });
    });

    // Passes before #1556 too: the pipeline's job list is already read whole for sign_evidence.
    it.each([...HTTP_FAILURES, ["404", { status: 404, body: '{"message":"404 Not Found"}' }, /FAILED: GET \S+ answered HTTP 404/]])(
      "the pipeline's job list (where build_launcher is looked for) answering %s on page 2 fails, naming the status and the URL",
      (_label, response, status) => {
        const own = filesPair(OLDER, filesOf(NORMAL));
        const routes = {
          ...without(world(own), pipelineKey(PIPE)),
          ...listingPages(pipelineJobs([]), response),
          ...servedAt((name) => launcherKey(LAUNCHER, name), NORMAL),
        };
        const r = carry({ routes });
        expectFailed(r, status);
        expect(output(r.prepare)).toContain(`${API}${pipelineKey(PIPE)}`);
      },
    );

    it("a chunked archive (no length header) of 64 MiB + 1 byte fails at the read cap, naming the URL and the limit", () => {
      const { routes } = normal();
      const key = launcherKey(LAUNCHER, AMD64);
      const r = carry({ routes: { ...routes, [key]: { repeat: { byte: 0x5a, count: ARCHIVE_CAP + 1 }, chunked: true } } });
      expectFailed(r, /FAILED: GET \S+ answered more than the 64M size limit/);
      expect(output(r.prepare)).toContain(`${API}${key}`);
    });

    it("an archive above the manifest's 1M cap but under 64M is carried: archives have their own cap, passed as --max-filesize 64M", () => {
      const big = { [AMD64]: Buffer.alloc(2 * 1024 * 1024 + 7, 0x5a), [ARM64]: NORMAL[ARM64] };
      const { own, routes } = normal({
        files: filesOf(big),
        served: {
          [launcherKey(LAUNCHER, AMD64)]: { repeat: { byte: 0x5a, count: big[AMD64].length } },
          [launcherKey(LAUNCHER, ARM64)]: archiveRoute(big[ARM64]),
        },
      });
      const r = carry({ routes });
      expectCarried(r, own, big);
      const archiveCalls = r.calls().filter((argv) => argv.some((arg) => arg.includes("/.orbit-launcher-artifacts/")));
      expect(archiveCalls).toHaveLength(2);
      for (const argv of archiveCalls) {
        const at = argv.findIndex((arg) => arg === "--max-filesize" || arg.startsWith("--max-filesize="));
        expect(at).toBeGreaterThanOrEqual(0);
        const value = argv[at].includes("=") ? argv[at].split("=")[1] : argv[at + 1];
        const m = /^(\d+)([KkMmGg]?)$/.exec(value);
        expect(m, value).not.toBeNull();
        expect(Number(m[1]) * { "": 1, k: 1024, m: 1048576, g: 1073741824 }[m[2].toLowerCase()]).toBe(ARCHIVE_CAP);
      }
    });

    it("sha256sum missing is a tooling failure, never 'not carrying'", () => {
      const { routes } = normal();
      const r = carry({ routes, without: ["sha256sum"] });
      expectFailed(r, /sha256sum/);
    });
  });

  it("the token is never in curl's argv nor in the log, on a carry that fetches all four archives", () => {
    const { routes } = rebuild();
    const r = carry({ routes }, CURRENT);
    expect(r.result.status, r.result.stderr + r.result.stdout).toBe(0);
    const archiveUrls = r.requestedKeys().filter((key) => key.includes(".tar.gz"));
    expect(archiveUrls).toHaveLength(4);
    expectTokenOnlyInHeaderFile(r);
    expectNoToken(r.prepare);
    expectNoToken(r.final);
  });
});

// G-L1 (#1670): the file used to leave carry-previous-* folders in the system
// temp folder on every run. Every folder created while this file ran must be
// gone when it ends (the folders other processes made earlier are not ours).
const carryFoldersStartedAt = Date.now() - 1000;
const carryFolders = () =>
  readdirSync(tmpdir(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("carry-previous-"))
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

describe("scripts/ci/carry-previous-release.sh names the cause when its set-up fails (group 6 D-F1-2)", () => {
  const realTool = (name) => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8", ...processGuard() }).stdout.trim();
  const failing = (name, match) => ({
    [name]: `#!/usr/bin/env bash\ncase "$*" in *${match}*) echo "${name}: simulated failure" >&2; exit 1 ;; esac\nexec "${realTool(name)}" "$@"\n`,
  });

  it.each([
    ["the token header file cannot be made", failing("mktemp", "carry-previous-header")],
    ["the supply-chain folder cannot be made", failing("mkdir", ".orbit-supply-chain")],
  ])("%s: the script's own FAILED line names it", (_label, shims) => {
    const r = carry({ routes: world(pair(OLDER)), shims });
    expect(r.prepare.status, r.prepare.stderr + r.prepare.stdout).not.toBe(0);
    expect(output(r.prepare)).toMatch(/carry-previous-release: FAILED: /u);
  });
});
