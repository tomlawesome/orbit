#!/bin/sh
# #2039 ruling v2 section 4 B: the one fake `timeout` of the installer and repair test harnesses. Given a
# marker directory it keeps no clock.
#   timeout [-k D|--kill-after=D] [-s SIG|--signal=SIG] DURATION COMMAND [ARGS...]
# With $ORBIT_TIMEOUT_SHIM_DIR set, the command runs and its status passes through, and:
#   - a fake that hangs writes $ORBIT_TIMEOUT_SHIM_DIR/hung-<name> and then execs `sleep infinity`; once a hung-*
#     marker appears the command gets SIG (TERM by default, then CONT), as timeout(1) would send it, and the shim
#     exits 124. With -k, a command that shows it ignored that signal (writes ignored-term-<name> in the same
#     directory, from its trap) gets KILL, as the kill-after grace would end it.
#   - a slow fake writes simulated seconds to $ORBIT_TIMEOUT_SHIM_DIR/simulated-<name>; a largest value over the
#     bound makes the exit 124 once the command has ended.
#   hung-*, ignored-term-* and simulated-* files found at the start of a call are removed first.
# Without it, the call goes to the next `timeout` on PATH (see below).
# $FAKE_TIMEOUT_LOG, when set, gets one line per call: the shim's own arguments.
# Waiting for a marker uses wait_for_prefix from scripts/test-wait.sh, the one poll; this file never sleeps.
if [ -n "${FAKE_TIMEOUT_LOG:-}" ]; then printf '%s\n' "$*" >> "$FAKE_TIMEOUT_LOG"; fi

shim=$(readlink -f "$0")
dir=${ORBIT_TIMEOUT_SHIM_DIR:-}
if [ -z "$dir" ]; then
  # No marker directory (a test that has not moved onto the shim, or a step the product runs under `env -i`):
  # hand the call to the next `timeout` on PATH, as the harnesses' old wrappers did.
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

rm -f "$dir"/hung-* "$dir"/ignored-term-* "$dir"/simulated-*

. "$(dirname "$shim")/../test-wait.sh"

# The bound in seconds: N, Ns, Nm, Nh or Nd, as timeout(1) reads it. 0 means no bound.
bound=$(printf '%s\n' "$duration" | awk '{
  n = $0; u = substr(n, length(n)); m = 1
  if (u == "s") n = substr(n, 1, length(n) - 1)
  else if (u == "m") { m = 60; n = substr(n, 1, length(n) - 1) }
  else if (u == "h") { m = 3600; n = substr(n, 1, length(n) - 1) }
  else if (u == "d") { m = 86400; n = substr(n, 1, length(n) - 1) }
  print n * m
}')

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

exec 3<&0
"$@" <&3 3<&- &
pid=$!
exec 3<&-
for forwarded in TERM INT HUP QUIT; do
  trap "kill -s $forwarded $pid 2>/dev/null" "$forwarded"
done

reap() {
  while :; do
    wait "$pid"
    status=$?
    kill -0 "$pid" 2>/dev/null || return "$status"
  done
}

if wait_for_prefix "$dir/hung-" "$pid"; then
  signal_tree "$signal" "$pid"
  signal_tree CONT "$pid"
  if [ -n "$kill_after" ] && wait_for_prefix "$dir/ignored-term-" "$pid"; then signal_tree KILL "$pid"; fi
  reap
  exit 124
fi
reap
status=$?
for f in "$dir"/simulated-*; do
  [ -e "$f" ] || continue
  if awk -v b="$bound" '{ if (b > 0 && $1 + 0 > b + 0) found = 1 } END { exit !found }' "$f"; then exit 124; fi
done
exit "$status"
