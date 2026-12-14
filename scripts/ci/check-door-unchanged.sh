#!/usr/bin/env bash
# Fails when the copy of orbit-site's door folder has been edited by hand
# (#1371, item 6): the copy in web/src/lib/door/ is only ever changed by
# scripts/ci/import-door.sh, which records the sha256 tree hash of what it
# wrote in web/src/lib/door.upstream.json. This recomputes that hash from the
# files on disk and compares. A changed, added, renamed or deleted file in the
# copy all fail it; the fix is to make the change in ai/orbit-site (ADR-0001
# there) and let the import carry it here, not to edit the copy.
#
# Offline and cheap: it reads two paths in this checkout and runs sha256sum
# over them. No token, no network, no git.
#
# While neither the copy nor the record exists, nothing has been imported yet:
# that passes, and says so. One without the other is a failure.
#
# The 404's words (web/src/lib/notfound/, notfound.upstream.json; #2048) are
# vendored the same way by the same import, and checked the same way here.
#
# Usage:
#   scripts/ci/check-door-unchanged.sh
set -Eeuo pipefail
set +x

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/ci/door-tree-hash.sh
source "$repo_dir/scripts/ci/door-tree-hash.sh"

log() { printf 'check-door-unchanged: %s\n' "$1"; }
fail() { printf 'check-door-unchanged: %s\n' "$1" >&2; exit 1; }

# check_copy <name> <copy path under web/src/lib> <record file under web/src/lib> <upstream folder>
check_copy() {
  local name="$1" copy_rel="web/src/lib/$2" record_rel="web/src/lib/$3" upstream_dir="$4"
  local copy_dir="$repo_dir/$copy_rel" record_file="$repo_dir/$record_rel" recorded actual
  if [[ ! -e "$copy_dir" && ! -e "$record_file" ]]; then
    log "the ${name} has not been imported yet (no ${copy_rel}/ and no ${3}); nothing to check."
    return 0
  fi
  [[ -d "$copy_dir" ]] || fail "${record_rel} exists but the ${name} copy ${copy_rel}/ does not."
  [[ -f "$record_file" ]] || fail "the ${name} copy ${copy_rel}/ exists but ${record_rel} does not, so it cannot be checked."

  recorded="$(node -e '
    const record = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(typeof record.tree === "string" ? record.tree : "");
  ' "$record_file")" || fail "${record_rel} is not valid JSON."
  [[ "$recorded" =~ ^[0-9a-f]{64}$ ]] || fail "${record_rel} has no sha256 \"tree\"."

  actual="$(door_tree_hash "$copy_dir")" || fail "could not hash the ${name} copy ${copy_rel}/."

  if [[ "$actual" != "$recorded" ]]; then
    fail "the ${name} copy ${copy_rel}/ was edited: its tree hash is ${actual}, $(basename "$record_rel") records ${recorded}. The copy is only ever changed by scripts/ci/import-door.sh; make the change in ai/orbit-site's ${upstream_dir}/ instead (#1371)."
  fi
  log "the ${name} copy matches $(basename "$record_rel") (${recorded})."
}

check_copy door door door.upstream.json assets/door
check_copy notfound notfound notfound.upstream.json assets/notfound
