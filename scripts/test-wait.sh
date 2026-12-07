# Source this file. wait_for_path PATH [PID]: wait until PATH exists (return 0).
# With PID, return 1 if that process exits first. The poll interval lives here;
# there is no try count: the caller's own limit ends the wait.
wait_for_path() {
  while [ ! -e "$1" ]; do
    if [ -n "${2:-}" ] && ! kill -0 "$2" 2>/dev/null; then
      [ -e "$1" ] && return 0
      return 1
    fi
    sleep 0.05
  done
}
