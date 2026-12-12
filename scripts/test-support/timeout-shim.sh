#!/bin/sh
# #2039 ruling v2 section 4 B: the one fake `timeout` of the installer and repair test harnesses. Given a
# marker directory it keeps no clock.
#   timeout [-k D|--kill-after=D] [-s SIG|--signal=SIG] DURATION COMMAND [ARGS...]
# The marker directory is $ORBIT_TIMEOUT_SHIM_DIR or, when that is unset (a step the product runs under `env -i`),
# the one line of .timeout-shim-dir next to the installed shim (installTimeoutShim(binDir, dir) writes it).
# With one, the command runs with ORBIT_TIMEOUT_SHIM_DIR and ORBIT_TIMEOUT_SHIM_CALL=<this call's pid> exported,
# its status passes through, and:
#   - a fake that hangs writes hung-<name>.<call> (hung-<name> when it has no call) in the directory and then
#     execs `sleep infinity`; once a marker of this call appears the command gets SIG (TERM by default, then CONT),
#     as timeout(1) would send it, and the shim exits 124. With -k, a command that shows it ignored that signal
#     (writes ignored-term-<name>[.<call>] from its trap) gets KILL, as the kill-after grace would end it.
#   - a slow fake writes simulated seconds to simulated-<name>[.<call>]; a value over the bound makes the exit 124
#     once the command has ended (an unscoped one only if it appeared after the call started).
#   A call sees its own markers, and unscoped ones that appear after it started, only while no nested shim call runs
#   under it (a nested call registers itself as nested-<parent call>.<its call>). The marker counts only while the
#   command still runs: a command that has exited keeps its own status, as with timeout(1).
#   A call removes only markers scoped to itself (left by an earlier process with the same pid); the harness clears
#   the rest once per test (resetTimeoutShim in timeout-shim.mjs).
#   Each call ended on a marker appends "fired <call> <marker> 124 <duration> <command...>" to fired.log there.
# Without a marker directory the call goes to the next `timeout` on PATH (see below).
# $FAKE_TIMEOUT_LOG, when set, gets one line per call: the shim's own arguments.
# The shim's shell blocks in `wait` on the command, so a command that ends on its own is reaped at once with no poll.
# A watcher started beside it polls for a hung- marker with wait_until from scripts/test-wait.sh, the one poll; this
# file never sleeps. The watcher holds none of the caller's stdin, stdout or stderr and is ended when the command ends.
if [ -n "${FAKE_TIMEOUT_LOG:-}" ]; then printf '%s\n' "$*" >> "$FAKE_TIMEOUT_LOG"; fi

shim=$(readlink -f "$0")
dir=${ORBIT_TIMEOUT_SHIM_DIR:-}
case $0 in */*) here=${0%/*} ;; *) here=. ;; esac
if [ -z "$dir" ] && [ -f "$here/.timeout-shim-dir" ]; then IFS= read -r dir < "$here/.timeout-shim-dir"; fi
if [ -z "$dir" ]; then
  # No marker directory (a test that has not moved onto the shim): hand the call to the next `timeout` on PATH,
  # as the harnesses' old wrappers did.
  IFS_=$IFS; IFS=:
  for part in $PATH; do
    IFS=$IFS_
    [ -x "$part/timeout" ] || continue
    [ "$(readlink -f "$part/timeout")" = "$shim" ] && continue
    exec "$part/timeout" "$@"
  done
  IFS=$IFS_
  echo "timeout shim: no marker directory and no other timeout on PATH" >&2
  exit 125
fi

signal=TERM
kill_after=""
while [ $# -gt 0 ]; do
  case $1 in
    -k | --kill-after) kill_after=$2; shift 2 ;;
    --kill-after=*) kill_after=${1#*=}; shift ;;
    -k?*) kill_after=${1#-k}; shift ;;
    -s | --signal) signal=$2; shift 2 ;;
    --signal=*) signal=${1#*=}; shift ;;
    -s?*) signal=${1#-s}; shift ;;
    --foreground | --preserve-status | -v | --verbose) shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
duration=$1
shift

call=$$
parent=${ORBIT_TIMEOUT_SHIM_CALL:-}

# Scoped to a call: <prefix><name>.<digits>.
scoped() {
  base=${1##*/}
  suffix=${base##*.}
  [ "$base" != "$suffix" ] || return 1
  case $suffix in '' | *[!0-9]*) return 1 ;; esac
}
# Scoped to another call.
others() { scoped "$1" && [ "${1##*.}" != "$call" ]; }

# Written by the watcher before it signals the command; no marker glob (hung-, ignored-term-, simulated-, nested-)
# matches it. The shim removes it once read.
flag=$dir/watcher-fired.$call
rm -f "$dir"/hung-*".$call" "$dir"/ignored-term-*".$call" "$dir"/simulated-*".$call" "$flag"
nl='
'
# Unscoped markers already there when this call starts are not this call's to react to.
before=$nl
for f in "$dir"/hung-* "$dir"/ignored-term-* "$dir"/simulated-*; do
  [ -e "$f" ] || continue
  scoped "$f" || before=$before${f##*/}$nl
done

. "${shim%/*}/../test-wait.sh"

nested_running() {
  for n in "$dir/nested-$call".*; do
    [ -e "$n" ] && return 0
  done
  return 1
}

# A marker with this prefix that this call reacts to (its name goes to $found): its own, or an unscoped one that
# appeared after this call started while nothing nested runs.
seen() {
  for f in "$dir/$1"*; do
    [ -e "$f" ] || continue
    others "$f" && continue
    found=${f##*/}
    case $found in *".$call") found=${found%".$call"}; return 0 ;; esac
    case $before in *"$nl$found$nl"*) continue ;; esac
    nested_running || return 0
  done
  return 1
}

# The command still runs (not exited, not a zombie waiting to be reaped).
running() {
  case $(ps -o stat= -p "$pid" 2>/dev/null) in '' | Z*) return 1 ;; esac
}

# timeout(1) signals its own process group; the shim shares its caller's, so it signals the command and every
# descendant still in the shim's group (one that moved to a group or session of its own is out of reach, as there).
signal_tree() {
  pids=$(ps -e -o pid= -o ppid= -o pgid= | awk -v root="$2" -v group="$(ps -o pgid= -p $$ | tr -d ' ')" '
    { parent[$1] = $2; pg[$1] = $3 }
    END {
      for (p in parent) {
        q = p
        while (q != "" && q != root && q != 1 && q != 0) q = parent[q]
        if (q == root && (p == root || pg[p] == group)) print p
      }
    }')
  for p in $pids; do kill -s "$1" "$p" 2>/dev/null; done
}

# The bound in seconds: N, Ns, Nm, Nh or Nd, as timeout(1) reads it. 0 means no bound.
bound_of() {
  printf '%s\n' "$duration" | awk '{
    n = $0; u = substr(n, length(n)); m = 1
    if (u == "s") n = substr(n, 1, length(n) - 1)
    else if (u == "m") { m = 60; n = substr(n, 1, length(n) - 1) }
    else if (u == "h") { m = 3600; n = substr(n, 1, length(n) - 1) }
    else if (u == "d") { m = 86400; n = substr(n, 1, length(n) - 1) }
    print n * m
  }'
}

if [ -n "$parent" ]; then
  : > "$dir/nested-$parent.$call"
  trap 'rm -f "$dir/nested-$parent.$call"' EXIT
fi

export ORBIT_TIMEOUT_SHIM_DIR="$dir" ORBIT_TIMEOUT_SHIM_CALL="$call"
exec 3<&0
"$@" <&3 3<&- &
pid=$!
exec 3<&-

# The watcher, as timeout(1)'s timer: it polls for this call's hung- marker and, while the command still runs, records
# the call (flag, then fired.log), signals the command's tree and, with -k, KILLs it once it shows it ignored that.
# It ignores TERM from the moment it fires, so the shim's TERM ends it only while it still polls; the shim then
# waits for it, so the flag and the fired.log line are either both written or neither. It is a child of the shim,
# not of the command, so signal_tree never reaches it or the shim.
(
  trap - EXIT
  if wait_until "$pid" seen hung- && { trap '' TERM; running; }; then
    : > "$flag"
    printf 'fired %s %s 124 %s %s\n' "$call" "$found" "$duration" "$*" >> "$dir/fired.log"
    signal_tree "$signal" "$pid"
    signal_tree CONT "$pid"
    if [ -n "$kill_after" ] && wait_until "$pid" seen ignored-term-; then signal_tree KILL "$pid"; fi
  fi
) < /dev/null > /dev/null 2>&1 &
watcher=$!

for forwarded in TERM INT HUP QUIT; do
  trap "kill -s $forwarded $pid 2>/dev/null" "$forwarded"
done

# A wait cut short by a forwarded signal returns above 128 with the command still alive: wait again. The shell's
# report of a job ended by a signal ("Terminated") goes nowhere, as timeout(1) prints none.
reap() {
  while :; do
    wait "$pid" 2>/dev/null
    status=$?
    kill -0 "$pid" 2>/dev/null || return "$status"
  done
}

reap
status=$?
kill -s TERM "$watcher" 2>/dev/null
while :; do
  wait "$watcher" 2>/dev/null
  kill -0 "$watcher" 2>/dev/null || break
done
if [ -e "$flag" ]; then
  rm -f "$flag"
  exit 124
fi
bound=""
for f in "$dir"/simulated-*; do
  [ -e "$f" ] || continue
  others "$f" && continue
  case $before in *"$nl${f##*/}$nl"*) continue ;; esac
  [ -n "$bound" ] || bound=$(bound_of)
  if awk -v b="$bound" '{ if (b > 0 && $1 + 0 > b + 0) found = 1 } END { exit !found }' "$f"; then exit 124; fi
done
exit "$status"
