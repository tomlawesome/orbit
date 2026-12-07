# Source this file. wait_for_path PATH [PID]: wait until PATH exists (return 0).
# With PID, return 1 if that process exits first. wait_for_prefix PREFIX [PID]
# does the same for any path starting with PREFIX (#2039 chunk 5, the timeout
# shim's hung-<name> markers). wait_until PID CMD [ARGS...] waits until CMD
# succeeds (PID may be empty). The poll interval lives here, once; there is no
# try count: the caller's own limit ends the wait.
_test_wait_until() {
  _test_wait_pid=$1
  shift
  while ! "$@"; do
    if [ -n "$_test_wait_pid" ] && ! kill -0 "$_test_wait_pid" 2>/dev/null; then
      "$@" && return 0
      return 1
    fi
    sleep 0.05
  done
}
_test_wait_any() {
  for _test_wait_path in "$1"*; do
    [ -e "$_test_wait_path" ] && return 0
  done
  return 1
}
wait_for_path() { _test_wait_until "${2:-}" test -e "$1"; }
wait_for_prefix() { _test_wait_until "${2:-}" _test_wait_any "$1"; }
wait_until() { _test_wait_until "$@"; }
