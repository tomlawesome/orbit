import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { scratchDir } from "./repair-test-harness.mjs";
import { shimFired, TIMEOUT_SHIM_PATH } from "./test-support/timeout-shim.mjs";

const TEST_WAIT = join(dirname(fileURLToPath(import.meta.url)), "test-wait.sh");

// Shared by the repair privilege-drop tests (#1848, #1857, #1858): root is simulated by PATH shims, since the
// tests have no real root. Moved here unchanged from repair-retire-privdrop-1848.test.mjs, plus the `variant`
// option of privShims (a setpriv that misbehaves, #1858).

export const UID = process.getuid();
export const GID = process.getgid();
export const USER_NAME = spawnSync("id", ["-un"], { encoding: "utf8" }).stdout.trim();
export const realTool = (name) => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();

const TOOLS = ["mktemp", "dd", "chmod", "mv", "rm", "rmdir", "mkdir"];

// Bash source of each tool shim (String.raw, so bash's own ${...} is not JS interpolation; __TOKENS__ are filled in).
// Besides the marker log, each call records what the process it runs in actually inherited, read from /proc at
// the moment the tool starts (the real child of setpriv, whatever the code put in between): open fds other than
// 0-2, where stdin points, the session id, and the parent's command line (to tell the owner-write script,
// whose stdin legitimately carries the bytes, from every other child).
const TOOL_SHIM = String.raw`under=0
for a in "$@"; do
  [[ "$a" == -* ]] && continue
  case "$a" in of=*|if=*) a="\${a#*=}";; esac
  case "$a" in /*) p="$a";; *) p="$PWD/$a";; esac
  case "$p" in '__TARGET__'|'__TARGET__'/*) under=1;; esac
done
find /proc/$$/fd -mindepth 1 -printf '%f:%l\n' > '__FDLIST__' 2>/dev/null
fds=""
while IFS=: read -r n t; do
  case "$n" in 0|1|2|255) continue;; esac
  case "$t" in /proc/*/fd) continue;; esac
  fds="$fds $n:$t"
done < '__FDLIST__'
si="$(readlink /proc/$$/fd/0 2>/dev/null)"
sid="$(sed 's/.*) //' /proc/$$/stat | cut -d' ' -f4)"
pcmd="$(tr '\0' ' ' < /proc/$PPID/cmdline 2>/dev/null)"
printf '%s|%s|%s|%s|%s|%s\n' '__TOOL__' "\${ORBIT_TEST_PRIVDROP:-0}" "$sid" "$si" "$fds" "$pcmd" >> '__CHILDLOG__'
printf '%s|%s|%s|%s|%s\n' '__TOOL__' "\${ORBIT_TEST_PRIVDROP:-0}" "$(export -p | grep -c 'secret-marker-1848')" "\${HOME-}:\${USER-}:\${LOGNAME-}" "$(compgen -e | tr '\n' ' ')" >> '__ENVLOG__'
__FAILRULE__
printf '%s marker=%s under=%s cwd=%s args=%s\n' '__TOOL__' "\${ORBIT_TEST_PRIVDROP:-0}" "$under" "$PWD" "$*" >> '__TOOLLOG__'
exec '__REAL__' "$@"
`.replaceAll("\\${", "${");

// stat shim: lies about what a simulated run cannot make true without a second user. For the folder ".": the
// group (%g, %G) becomes a gid that is not the test user's primary group. For ".orbit-secrets" (dir) or
// ".orbit-secrets/smtp-password" (file), ".env-orbit" (env), "orbit-install-backups" (backups) or a dated folder
// under it (undo): the owner (%u, %U) becomes root.
const STAT_SHIM = String.raw`args=("$@"); last="\${args[$((\${#args[@]} - 1))]}"
if [[ "$last" == . || "$last" == ./ ]] && [[ -n '__FAKEGID__' ]]; then
  for i in "\${!args[@]}"; do
    args[$i]="\${args[$i]//%g/__FAKEGID__}"; args[$i]="\${args[$i]//%G/orbit-fake-group}"
  done
fi
case "$last" in
  *orbit-install-backups|*orbit-install-backups/) lie=backups;;
  *orbit-install-backups/[0-9]*) lie=undo;;
  *.env-orbit) lie=env;;
  *.orbit-secrets/smtp-password) lie=file;;
  *.orbit-secrets|*.orbit-secrets/) lie=dir;;
  *) lie="";;
esac
if [[ -n "$lie" && "$lie" == '__ROOTOWNED__' ]]; then
  for i in "\${!args[@]}"; do
    args[$i]="\${args[$i]//%u/0}"; args[$i]="\${args[$i]//%U/root}"
  done
fi
exec '__REAL__' "\${args[@]}"
`.replaceAll("\\${", "${");

// What a misbehaving setpriv does (#1858): `variant` is { kind, match } where match is a bash case pattern over the
// setpriv call's whole argument string (default: every call). Off the timeout shim each variant bounds its own
// lifetime (a leak ends within ~40 s); on it (#2039 chunk 5, every stalling variant) a stall writes a shim marker
// and lasts until it is signalled. Either way it logs the pids it leaves, for privShims().cleanup().
// Except run-then-stop, a variant never runs the command it was asked to, so it leaves nothing in the folder.
//   stop        SIGSTOPs itself
//   ignore-term ignores TERM (it logs it, stallBody) and waits (off the shim at most 40 s; on it, stopped, until KILL)
//   grandchild  leaves a background process holding stdout and stderr, and exits 0 (off the shim the process lasts
//               25 s; on it, it writes its marker once the step has exited and lasts until it is killed)
//   run-then-stop  runs the command it was asked to (as the owner), then SIGSTOPs itself: the step made its
//               change and then timed out (#1872 V10)
//   run-then-ignore-term  runs the command it was asked to, then ignores TERM and waits, as ignore-term (#1873)
//   (#1954: both run-then-stop and run-then-ignore-term run the command before the step's clock starts, timeoutShim)
//   run-then-flood  runs the command it was asked to (its output discarded), then writes 8 MiB to stdout and exits 1 (#1873)
//   flood       writes 8 MiB (no newline) to stdout and to stderr, and exits 1
/**
 * The shell of a stalled owner child (#1933): `stop` SIGSTOPs itself, `ignore-term` waits out at most 40 s and
 * ignores TERM. Each logs its pid to `pidLog` and, to `sigLog`, "<pid> TERM" when TERM reaches it and "<pid>
 * ran-out" when it ended on its own after its 40 s. A stopped child exits on the TERM (it arrives with CONT); a
 * TERM-proof one logs the TERM, keeps waiting and can only end by KILL. stalledSteps() reads the two logs.
 */
// #2039 chunk 5: under the timeout shim (ORBIT_TIMEOUT_SHIM_CALL set) a stalled child first writes
// hung-stall.<call>, so the shim ends it with no clock; the TERM-proof one also writes ignored-term-stall.<call> from
// its trap, so the shim's kill-after sends KILL, and it waits stopped (no 40 s of its own). Off the shim, as before.
// `unscoped`: a stall that outlives its step (a child of the step in the step's own session, which the step's
// timeout cannot reach) writes plain hung-stall-<pid>, so root's readers of the pipe it holds, other calls, react
// too (each call reacts only to unscoped markers newer than itself, hence the pid). Out of the TERM's reach, it also
// writes plain ignored-term-stall-<pid> first: the step that waits on it outlasts TERM, so the kill-after ends it
// with KILL, as the grace of timeout(1) would.
export function stallBody(kind, pidLog, sigLog, { unscoped = false } = {}) {
  const SHIM_MARK = (marker) =>
    unscoped ? `: > "$ORBIT_TIMEOUT_SHIM_DIR/ignored-term-${marker.replace(/^(hung|ignored-term)-/u, "")}-$$"; : > "$ORBIT_TIMEOUT_SHIM_DIR/${marker}-$$"` : `: > "$ORBIT_TIMEOUT_SHIM_DIR/${marker}.$ORBIT_TIMEOUT_SHIM_CALL"`;
  if (kind === "stop") return `echo $$ >> '${pidLog}'; trap 'echo "$$ TERM" >> '"'"'${sigLog}'"'"'; exit 1' TERM; if [ -n "\${ORBIT_TIMEOUT_SHIM_CALL:-}" ]; then ${SHIM_MARK("hung-stall")}; fi; kill -STOP $$`;
  if (kind === "ignore-term") {
    const onShim = `trap 'echo "$$ TERM" >> '"'"'${sigLog}'"'"'; ${SHIM_MARK("ignored-term-stall")}' TERM; ${SHIM_MARK("hung-stall")}; while :; do kill -STOP $$; done`;
    // shell-sleep-ok -- fallback with no timeout shim: a step that really outlasts TERM until the kill-after ends it
    return `echo $$ >> '${pidLog}'; if [ -n "\${ORBIT_TIMEOUT_SHIM_CALL:-}" ]; then ${onShim}; fi; trap 'echo "$$ TERM" >> '"'"'${sigLog}'"'"'' TERM; for _i in $(seq 1 40); do sleep 1; done; echo "$$ ran-out" >> '${sigLog}'`;
  }
  throw new Error(`unknown stall ${kind}`);
}

/** Each stalled child logged in `pidLog`/`sigLog` (stallBody): whether TERM reached it, whether it ran out its own wait, and whether it still runs. */
export function stalledSteps(pidLog, sigLog) {
  const read = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  const signals = read(sigLog);
  return read(pidLog).map((pid) => ({ pid, term: signals.includes(`${pid} TERM`), ranOut: signals.includes(`${pid} ran-out`), alive: running(pid) }));
}

function running(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)[0] !== "Z";
  } catch {
    return false;
  }
}

/** repair.sh's owner_step_grace (repair.sh:1590): root's reader of an owner step is bounded at the limit plus this. */
export const OWNER_STEP_GRACE = 5;

/**
 * #2039 chunk 5 (review): the timeout shim, not a clock, ended the stall, and the call it ended carried the bound
 * the product gave it. A stalled step ends its own call (the shim's record names `setsid ... setpriv ...`, the
 * hung-stall marker and the step limit `limitSeconds`); a grandchild holding the pipe ends only root's reader of it
 * (`head`, bounded at the limit plus OWNER_STEP_GRACE), never the step's call, which exited 0 before the
 * grandchild's marker appeared.
 */
export function expectShimEnded(shims, limitSeconds) {
  const fired = shims.fired();
  const all = JSON.stringify(fired);
  if (shims.variantKind === "grandchild") {
    expect(fired.length, "the shim ended no call on the grandchild's marker").toBeGreaterThan(0);
    for (const call of fired) {
      expect(call.marker, all).toMatch(/^hung-grandchild-\d+$/u);
      expect(call.command, `a call other than root's reader of the pipe was ended: ${all}`).toMatch(/^head /u);
    }
    expect(fired.some((call) => call.duration === String(limitSeconds + OWNER_STEP_GRACE)), `no reader call ended carried the bound ${limitSeconds} + ${OWNER_STEP_GRACE}: ${all}`).toBe(true);
    return;
  }
  expect(fired.some((call) => call.marker === "hung-stall" && call.status === 124 && call.duration === String(limitSeconds) && /^setsid .*setpriv /u.test(call.command)), `the shim did not end the step's own call, bounded at ${limitSeconds}, on its stall marker: ${all}`).toBe(true);
}

/**
 * #1933 (owner 77a): what a stalled owner step must show, in place of a time budget. Every child the shim stalled
 * received TERM, did not end on its own (so a TERM-proof one was ended by KILL), and was gone when repair returned;
 * and repair printed the line that the step timed out after `limitSeconds` s and was stopped.
 */

export function expectStalledStepsEnded(steps, result, limitSeconds) {
  expect(steps.length, "no owner child stalled, so the test proves nothing").toBeGreaterThan(0);
  for (const step of steps) {
    expect(step.term, `the stalled owner child ${step.pid} never received TERM`).toBe(true);
    expect(step.ranOut, `the stalled owner child ${step.pid} ended on its own instead of being stopped`).toBe(false);
    expect(step.alive, `the stalled owner child ${step.pid} was still running after repair returned`).toBe(false);
  }
  const lines = result.stderr.split("\n").filter((line) => line.startsWith("Orbit repair:"));
  expect(lines.some((line) => line.includes(`timed out after ${limitSeconds} s and was stopped`)), `no line says a step timed out after ${limitSeconds} s and was stopped:\n${result.stderr.slice(0, 1500)}`).toBe(true);
}

// #1954: ORBIT_TEST_STEP_SLOWDOWN=<seconds> makes a run-then-stop or run-then-ignore-term step wait that long before it
// runs its command, as a loaded runner would. Off by default.
// ORBIT_TEST_SETPRIV_SLOWDOWN=<seconds> likewise delays the first three setpriv shim calls (start-up of the shim,
// not the command).
function slowSleep() {
  const slowdown = Number(process.env.ORBIT_TEST_STEP_SLOWDOWN ?? 0);
  // shell-sleep-ok -- a real delay the runner asks for (ORBIT_TEST_STEP_SLOWDOWN, a loaded runner); off by default
  return slowdown > 0 ? `sleep ${slowdown}; ` : "";
}

// #1954: the timeout shim of a run-then-stop or run-then-ignore-term variant. repair.sh starts every owner step as
// `timeout -k <grace> <limit> setsid --wait setpriv <options> -- <command>`, so the step's clock covers the command.
// For a setpriv call the setpriv shim would accept (the same user/group/no-new-privs check, not setprivFail) that
// matches the variant, this shim runs <command> as the owner first (after any slowdown) and only then starts the
// step's timeout (timeout(1), or with a marker directory the timeout shim, below), telling the setpriv shim
// (ORBIT_TEST_RAN_FIRST=1) to only stall. The command has therefore landed before
// the clock starts, whatever the runner's speed: the limit decides only how long the stall lasts, not the outcome.
// The setpriv call is logged here, before anything else, so a slow start of the setpriv shim cannot lose it.
// Every other accepted setpriv step runs directly, under no clock at all (no timeout is run): its own
// work is not what is under test, and a loaded runner must not cut it short (a cut-short earlier step also keeps the run from ever
// reaching the stalled one, #1954). Calls that are not setpriv steps pass through unchanged.
// #2039 chunk 5: with `shimDir` the step's timeout is the timeout shim, not timeout(1): this wrapper runs after the
// step's `env -i`, so it hands the shim its marker directory itself.
function timeoutShim(variant, dbGid, setprivFail, privLog, shimDir) {
  return String.raw`args=("$@")
relax=0
while [[ $# -gt 0 && "$1" != setpriv ]]; do shift; done
if [[ $# -gt 0 ]]; then
  shift
  ok=0
  [[ " $* " == *" --reuid=__UID__ "* && " $* " == *" --regid=__GID__ "* && " $* " == *" --no-new-privs "* ]] && ok=1
  case "$*" in __FAIL__) ok=0;; esac
  if [[ $ok -eq 1 ]]; then
    case "$*" in __MATCH__)
      printf '%s\n' "$*" >> '__PRIVLOG__'
      __SLOW__while [[ $# -gt 0 && "$1" != -- ]]; do shift; done; shift
      ( export ORBIT_TEST_PRIVDROP=1; "$@" ) >/dev/null 2>&1
      export ORBIT_TEST_RAN_FIRST=1;;
    *) relax=1;;
    esac
  fi
fi
if [[ "$relax" == 1 ]]; then
  i=0
  while [[ "\${args[$i]}" == -* ]]; do case "\${args[$i]}" in -k|-s) i=$((i + 2));; *) i=$((i + 1));; esac; done
  exec "\${args[@]:$((i + 1))}"
fi
__ONSHIM__exec '__REAL__' "\${args[@]}"
`
    .replaceAll("\\${", "${")
    .replaceAll("__UID__", String(UID))
    .replaceAll("__GID__", String(dbGid))
    .replaceAll("__FAIL__", setprivFail ?? "__never__")
    .replaceAll("__MATCH__", variant.match ?? "*")
    .replaceAll("__PRIVLOG__", privLog)
    .replaceAll("__SLOW__", slowSleep())
    .replaceAll("__ONSHIM__", shimDir ? `export ORBIT_TIMEOUT_SHIM_DIR='${shimDir}'\n` : "")
    .replaceAll("__REAL__", shimDir ? TIMEOUT_SHIM_PATH : realTool("timeout"));
}

function variantSnippet(variant, pidLog, sigLog) {
  if (!variant) return "";
  // #1954: a run-then-stop or run-then-ignore-term step normally ran its command already, in the timeout shim
  // (timeoutShim), before the step's clock started; it then only stalls. Run here only when no timeout shim did.
  const runFirst = `if [[ "\${ORBIT_TEST_RAN_FIRST:-}" != 1 ]]; then ${slowSleep()}while [[ $# -gt 0 && "$1" != -- ]]; do shift; done; shift; ( export ORBIT_TEST_PRIVDROP=1; "$@" ) >/dev/null 2>&1; fi`;
  const body = {
    stop: `${stallBody("stop", pidLog, sigLog)}; exit 1`,
    "ignore-term": `${stallBody("ignore-term", pidLog, sigLog)}; exit 1`,
    // #2039 chunk 5: under the timeout shim the grandchild sleeps for ever and, once the step has exited (its own
    // call then keeps status 0), writes an unscoped hung-grandchild-<pid>: the stall is in root's readers of the pipe
    // it holds, calls other than this step's, which react to it. The wait is test-wait.sh's poll.
    // shell-sleep-ok -- fallback with no timeout shim: a grandchild that really outlives the step
    grandchild: `if [ -n "\${ORBIT_TIMEOUT_SHIM_CALL:-}" ]; then step=$$; ( . '${TEST_WAIT}'; wait_until "$step" false; : > "$ORBIT_TIMEOUT_SHIM_DIR/hung-grandchild-$BASHPID"; exec sleep infinity ) & echo $! >> '${pidLog}'; exit 0; fi; sleep 25 & echo $! >> '${pidLog}'; exit 0`,
    "run-then-stop": `${runFirst}; ${stallBody("stop", pidLog, sigLog)}; exit 1`,
    "run-then-ignore-term": `${runFirst}; ${stallBody("ignore-term", pidLog, sigLog)}; exit 1`,
    "run-then-flood": `while [[ $# -gt 0 && "$1" != -- ]]; do shift; done; shift; ( export ORBIT_TEST_PRIVDROP=1; "$@" ) >/dev/null 2>&1; head -c 8388608 /dev/zero | tr '\\0' a; exit 1`,
    flood: `head -c 8388608 /dev/zero | tr '\\0' a; head -c 8388608 /dev/zero | tr '\\0' a >&2; exit 1`,
  }[variant.kind];
  if (body === undefined) throw new Error(`unknown setpriv variant ${variant.kind}`);
  return `case "$*" in ${variant.match ?? "*"}) ${body};; esac`;
}

/**
 * Builds the shim directory. `setpriv: false` leaves setpriv off PATH altogether (every other executable of the
 * original PATH is linked into a private bin, setpriv excepted). `folderGid` makes `stat` report that gid for the
 * deployment folder; `rootOwned` ("dir", "file", "env", "backups" or "undo") makes it report root as the owner of
 * .orbit-secrets, its secret file, .env-orbit, orbit-install-backups or a dated folder under it. Logs, one line each:
 *   tools.log:   "<tool> marker=<0|1> under=<0|1> cwd=<cwd> args=<args>"   (under: names a path under the folder)
 *   child.log:   "<tool>|<marker>|<session id>|<stdin target>|<extra fds>|<parent command line>"
 *   setpriv.log: "<argv of the setpriv call>"   (and "BAD <argv>" when it lacks the three required options; exit 99)
 *   chown.log:   "<argv>"
 */
export function privShims(targetDir, { root = true, setpriv = true, setprivFail = null, folderGid = null, rootOwned = null, omit = [], getent = null, setsid = null, toolFail = null, dbGid = GID, variant = null, extraTools = [], ownerUnreadable = false } = {}) {
  const dir = scratchDir("orbit-repair-privdrop-shims-");
  const toolLog = join(dir, "tools.log");
  const privLog = join(dir, "setpriv.log");
  const chownLog = join(dir, "chown.log");
  const childLog = join(dir, "child.log");
  const envLog = join(dir, "env.log");
  const idLog = join(dir, "id.log");
  const pidLog = join(dir, "pids.log");
  const sigLog = join(dir, "signals.log");
  // #2039 chunk 5: a stalling variant runs on the timeout shim (no clock): its marker directory goes in env.
  const onShim = ["stop", "ignore-term", "grandchild", "run-then-stop", "run-then-ignore-term"].includes(variant?.kind);
  const shimDir = onShim ? scratchDir("orbit-repair-timeout-shim-") : null;
  const write = (name, body) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}`);
    chmodSync(join(dir, name), 0o755);
  };
  if (root) write("id", `printf '%s\\n' "$(readlink /proc/$$/fd/0)" >> '${idLog}'\nif [[ $# -eq 1 && "$1" == -u ]]; then echo 0; exit 0; fi\nexec '${realTool("id")}' "$@"\n`);
  if (setpriv) {
    // The group options are not checked here (acceptance 3 reads the log); the user and no-new-privs are.
    write(
      "setpriv",
      `# A setpriv call with only --pdeathsig is not a privilege drop (#1893): pass it through, unlogged.
case " $* " in *" --reuid"*|*" --regid"*|*" --init-groups "*|*" --clear-groups "*) ;; *" --pdeathsig"*) while [[ $# -gt 0 && "$1" != -- ]]; do shift; done; shift; exec "$@";; esac
# shell-sleep-ok -- a real delay the runner asks for (ORBIT_TEST_SETPRIV_SLOWDOWN, a loaded runner); off by default
[[ $(wc -l < '${privLog}' 2>/dev/null || echo 0) -lt 3 ]] && sleep ${Number(process.env.ORBIT_TEST_SETPRIV_SLOWDOWN ?? 0)}
[[ "\${ORBIT_TEST_RAN_FIRST:-}" == 1 ]] || printf '%s\\n' "$*" >> '${privLog}'
ok=0
[[ " $* " == *" --reuid=${UID} "* && " $* " == *" --regid=${dbGid} "* && " $* " == *" --no-new-privs "* ]] && ok=1
if [[ $ok -ne 1 ]]; then printf 'BAD %s\\n' "$*" >> '${privLog}'; exit 99; fi
case "$*" in ${setprivFail ?? "__never__"}) exit 1;; esac
${variantSnippet(variant, pidLog, sigLog)}
while [[ $# -gt 0 && "$1" != -- ]]; do shift; done
shift
export ORBIT_TEST_PRIVDROP=1
exec "$@"
`,
    );
    if (variant?.kind === "run-then-stop" || variant?.kind === "run-then-ignore-term") write("timeout", timeoutShim(variant, dbGid, setprivFail, privLog, shimDir));
  }
  for (const tool of [...TOOLS, ...extraTools]) {
    const rule = toolFail?.tool === tool ? `if [[ "\${ORBIT_TEST_PRIVDROP:-0}" == 1 ]]; then case "$*" in ${toolFail.match}) ${toolFail.emit}${toolFail.pass ? "" : "; exit 1"};; esac; fi` : "";
    write(tool, TOOL_SHIM.replaceAll("__FAILRULE__", rule).replaceAll("__ENVLOG__", envLog).replaceAll("__TARGET__", targetDir).replaceAll("__TOOL__", tool).replaceAll("__CHILDLOG__", childLog).replaceAll("__FDLIST__", join(dir, "fds.tmp")).replaceAll("__TOOLLOG__", toolLog).replaceAll("__REAL__", realTool(tool)));
  }
  // ownerUnreadable: `stat -c %u .` (the folder's owner) fails, as when the folder's status can't be read.
  if (ownerUnreadable) {
    write("stat", `last="\${@: -1}"\nfor a in "$@"; do if [[ "$a" == *%u* && "$last" == . ]]; then exit 1; fi; done\nexec '${realTool("stat")}' "$@"\n`);
  } else if (folderGid !== null || rootOwned !== null) {
    write("stat", STAT_SHIM.replaceAll("__FAKEGID__", folderGid === null ? "" : String(folderGid)).replaceAll("__ROOTOWNED__", rootOwned ?? "none").replaceAll("__REAL__", realTool("stat")));
  }
  // getent: null (the real one), "fail" (exit 2, no output), or a gid string (an entry for the test user with that primary gid).
  if (getent === "fail") write("getent", "exit 2\n");
  else if (getent !== null) write("getent", `if [[ "$1" == passwd && "$2" == ${UID} ]]; then echo '${USER_NAME}:x:${UID}:${getent}:test:/nonexistent:/bin/sh'; exit 0; fi\nexec '${realTool("getent")}' "$@"\n`);
  // setsid: null (the real one) or "no-wait" (util-linux before 2.31: rejects --wait).
  if (setsid === "no-wait") {
    write("setsid", `for a in "$@"; do if [[ "$a" == --wait || "$a" == -w ]]; then echo "setsid: unrecognized option '--wait'" >&2; exit 1; fi; done\ncase "$1" in --version|-V) echo 'setsid from util-linux 2.30';; --help|-h) echo 'Usage: setsid [options] <program> [arguments ...]'; exit 0;; esac\nexec '${realTool("setsid")}' "$@"\n`);
  }
  write("chown", `printf '%s\\n' "$*" >> '${chownLog}'\nexec '${realTool("chown")}' "$@"\n`);
  let path = `${dir}:${process.env.PATH}`;
  const omitted = new Set([...omit, ...(setpriv ? [] : ["setpriv"])]);
  if (omitted.size > 0) {
    const bin = scratchDir("orbit-repair-privdrop-bin-");
    for (const part of (process.env.PATH ?? "").split(":").filter(Boolean)) {
      if (!existsSync(part)) continue;
      for (const name of readdirSync(part)) {
        if (omitted.has(name) || existsSync(join(bin, name))) continue;
        try {
          symlinkSync(join(part, name), join(bin, name));
        } catch {
          // a name that cannot be linked is not needed
        }
      }
    }
    path = `${dir}:${bin}`;
  }
  const read = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  const children = () =>
    read(childLog).map((line) => {
      const [tool, marker, sid, stdin, fds, ...rest] = line.split("|");
      return { tool, marker, sid, stdin, fds: fds.trim(), parent: rest.join("|"), line };
    });
  return {
    env: { ORBIT_REPAIR_PROMPTS: "machine", PATH: path, ...(shimDir ? { ORBIT_TIMEOUT_SHIM_DIR: shimDir } : {}) },
    toolCalls: () => read(toolLog),
    setprivCalls: () => read(privLog),
    chownCalls: () => read(chownLog),
    envRecords: () => read(envLog).map((line) => { const [tool, marker, leak, ids, names] = line.split("|"); return { tool, marker, leak: Number(leak), ids, names: names.trim().split(/\s+/u).filter(Boolean), line }; }),
    idStdin: () => read(idLog),
    children,
    /** The children a stop or ignore-term variant stalled (stalledSteps); for a grandchild variant, meaningless. */
    stalledSteps: () => stalledSteps(pidLog, sigLog),
    /** The calls the timeout shim ended on a stall's marker (shimFired); [] when the variant is not on the shim. */
    fired: () => (shimDir ? shimFired(shimDir) : []),
    variantKind: variant?.kind ?? null,
    /** Kills every process a misbehaving setpriv variant left behind (pids it logged). */
    cleanup: () => {
      for (const pid of read(pidLog)) spawnSync("kill", ["-KILL", pid], { stdio: "ignore" });
    },
  };
}
