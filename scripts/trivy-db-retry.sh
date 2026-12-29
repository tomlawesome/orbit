#!/usr/bin/env bash
# Run one Trivy invocation, retrying only four download failures: the
# vulnerability DB, the Java DB, and an image lookup or an image layer whose
# registry refused the connection.
#
#   trivy-db-retry.sh <command> [args...]
#
# One refused HTTP request from the DB registry must not read as a policy
# verdict (#673). So: the wrapped command's exit status and output pass
# through untouched, except that a nonzero exit whose stderr carries one of
# the four error messages below is retried with linear backoff. Exhausted retries
# still fail the job, prefixed as infrastructure so the log cannot be
# mistaken for a scan finding. Nothing here retries a policy failure: a
# verdict from --exit-code carries no download signature and returns on the
# first attempt.
set -uo pipefail

max_attempts="${TRIVY_DB_RETRY_ATTEMPTS:-3}"
backoff_seconds="${TRIVY_DB_RETRY_BACKOFF_SECONDS:-15}"

# The two messages Trivy 0.72 prints when a DB pull fails: the main
# vulnerability DB (the #673 403) and the Java DB image scans may also fetch.
db_signature='failed to download vulnerability DB|failed to download Java DB'
# The runner's image cache refusing a layer part-way through a scan (#2127).
# Refused connections only: a 404 or a 401 is an answer, not an outage.
layer_signature='failed to get the layer content.*connect: connection refused'
# The same refusal before the first layer (#2171). Only the `remote error` line
# counts: Trivy also lists the Docker, containerd and Podman sockets it tried,
# and the scan job has none of them.
lookup_signature='^[[:space:]]*\* remote error: .*connect: connection refused[[:space:]]*$'

attempt=1
while true; do
  stderr_capture="$(mktemp)" || exit 70
  status=0
  "$@" 2> "$stderr_capture" || status=$?
  cat "$stderr_capture" >&2
  fault=""
  if [[ "$status" -ne 0 ]]; then
    if grep -qE "$db_signature" "$stderr_capture"; then
      fault="vulnerability DB download"
    elif grep -qE "$layer_signature" "$stderr_capture"; then
      fault="image layer download"
    elif grep -qE "$lookup_signature" "$stderr_capture"; then
      fault="image lookup"
    fi
  fi
  rm -f -- "$stderr_capture"
  if [[ -z "$fault" ]]; then
    exit "$status"
  fi
  if [[ "$attempt" -ge "$max_attempts" ]]; then
    printf 'trivy-db-retry: infrastructure failure: the %s failed on all %s attempts. This is registry availability, not a scan verdict; the scan never finished (#673, #2127).\n' \
      "$fault" "$max_attempts" >&2
    exit "$status"
  fi
  printf 'trivy-db-retry: %s failed (attempt %s of %s); retrying in %ss.\n' \
    "$fault" "$attempt" "$max_attempts" "$((backoff_seconds * attempt))" >&2
  sleep "$((backoff_seconds * attempt))"
  attempt=$((attempt + 1))
done
