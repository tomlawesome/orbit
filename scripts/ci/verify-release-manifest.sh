#!/usr/bin/env bash
#
# Verifies orbit-release-manifest.json's signature two ways (ADR-0031 #4),
# both against the same trusted key (cosign.pub): with cosign, and with
# openssl. Both must pass or this refuses -- proving on every publish that
# the openssl-compatible reading of a cosign key-based blob signature still
# holds, rather than assuming it. If a cosign upgrade ever changes the
# output format, this fails closed here rather than downstream in a user's
# get-orbit.sh, and the ADR's documented fallback is to sign with
# `openssl dgst -sha256 -sign` on the signing runner instead.
#
# cosign's key-based blob signature is the base64 of a DER-encoded ECDSA
# signature over the file's SHA-256, which is exactly what
# `openssl dgst -sha256 -verify` checks once the base64 is decoded back to
# the DER bytes.
#
# Called by publish_channel (scripts/ci/publish-channel.sh) before it
# creates the channel tag; shared by every other consumer named in
# ADR-0031 #5 (release-on-tag.yml, countersign.yml; amended #1107 option
# 21a) so the verification logic cannot fork into drifting copies -- call
# this, do not inline a second version.
#
# Usage:
#   scripts/ci/verify-release-manifest.sh <manifest-path> [signature-path]
#   scripts/ci/verify-release-manifest.sh <manifest-path> <signature-path> --retired-key <file name>
#
# signature-path defaults to "<manifest-path>.sig".
#
# Which key is trusted is decided by scripts/ci/lib-trusted-key.sh, the one
# rule every release verifier sources (#1231): the committed cosign.pub, or in
# a publish rehearsal the throwaway key it names. No variable names a key.
#
# --retired-key <file name> verifies against that one retired key instead,
# and only that one: cosign-retired/<file name> beside the trusted key. A
# signature by the trusted key is then refused, so the caller learns which key
# verified from which call passed. The name is a bare file name ending .pub;
# a slash, "..", any other ending or a file that is not there is refused.
# Only scripts/ci/carry-previous-release.sh passes it, for builds signed
# before a key rotation (docs/releasing.md).
#
# Inputs (environment):
#   ORBIT_PUBLISH_REHEARSAL, ORBIT_REHEARSAL_PUBLIC_KEY, CI_PIPELINE_SOURCE
#                        Read by scripts/ci/lib-trusted-key.sh; see there.
#   ORBIT_COSIGN         Optional; the cosign command to run, overridable
#                        only so tests can stub it. Real use resolves the
#                        pinned binary via scripts/ci/ensure-cosign.sh.
#
# Output: a one-line acceptance naming the manifest and signature paths on
# success; a refusal naming which of the two checks failed, on stderr, exit
# 1.
set -Eeuo pipefail

repo_root="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "${repo_root}"

fail() { printf 'verify-release-manifest: %s\n' "$1" >&2; exit 1; }

# shellcheck source=scripts/ci/lib-trusted-key.sh
source "${repo_root}/scripts/ci/lib-trusted-key.sh"

positional=()
retired_name=""
retired_given=false
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --retired-key)
      [[ "$retired_given" == false ]] || fail 'the --retired-key option is given more than once'
      [[ "$#" -ge 2 ]] || fail 'the --retired-key option needs a retired key file name'
      retired_given=true
      retired_name="$2"
      shift 2
      ;;
    -*) fail "unknown option: $1" ;;
    *)
      positional+=("$1")
      shift
      ;;
  esac
done
[[ "${#positional[@]}" -le 2 ]] || fail 'at most two paths are taken: the manifest and its signature'
manifest_path="${positional[0]:-}"
signature_path="${positional[1]:-${manifest_path:+${manifest_path}.sig}}"

[[ -n "$manifest_path" ]] || fail 'a manifest path is required as the first argument'
[[ -f "$manifest_path" ]] || fail "no manifest at ${manifest_path}"
[[ -n "$signature_path" ]] || fail 'no signature path (derived from the manifest path, or given as the second argument)'
[[ -f "$signature_path" ]] || fail "no signature at ${signature_path}"
[[ -s "$signature_path" ]] || fail "the signature at ${signature_path} is empty"

resolve_trusted_key "$repo_root" || fail "$trusted_key_refusal"
public_key="$trusted_key"
if [[ "$retired_given" == true ]]; then
  retired_key_name_ok "$retired_name" ||
    fail "--retired-key takes a bare file name ending .pub in cosign-retired/, not ${retired_name:-<empty>}; the retired key is refused"
  public_key="$(dirname -- "$trusted_key")/cosign-retired/${retired_name}"
  [[ -f "$public_key" ]] ||
    fail "the retired key cosign-retired/${retired_name} is not a file beside the trusted key (looked at ${public_key})"
fi

# --- Check 1: cosign, the same key-based, no-transparency-log stance every
# other verifier in this repository takes (scripts/ci/verify-validation-evidence.sh).
cosign_cmd="${ORBIT_COSIGN:-}"
if [[ -z "$cosign_cmd" ]]; then
  cosign_cmd="$(bash scripts/ci/ensure-cosign.sh)"
fi

cosign_err="$(mktemp)"
der_file="$(mktemp)"
trap 'rm -f "$cosign_err" "$der_file"' EXIT

if ! "$cosign_cmd" verify-blob \
  --key "$public_key" \
  --signature "$signature_path" \
  --insecure-ignore-tlog=true \
  "$manifest_path" > /dev/null 2> "$cosign_err"; then
  sed 's/^/verify-release-manifest: cosign: /' "$cosign_err" >&2
  fail "cosign could not verify ${signature_path} against ${manifest_path} with ${public_key}"
fi

# --- Check 2: openssl, decoding the same base64 cosign wrote back to the DER
# ECDSA signature bytes it always is, then checking it the plain way -- the
# fact this script proves on every publish rather than assumes, per ADR-0031
# #4.
if ! base64 -d < "$signature_path" > "$der_file" 2> /dev/null; then
  fail "the signature at ${signature_path} is not valid base64; cosign sign-blob output is always base64-encoded DER"
fi
[[ -s "$der_file" ]] || fail "the signature at ${signature_path} decoded to no bytes"

if ! openssl dgst -sha256 -verify "$public_key" -signature "$der_file" "$manifest_path" > /dev/null 2>&1; then
  fail "openssl could not verify ${signature_path} against ${manifest_path} with ${public_key}"
fi

printf 'verify-release-manifest: verified %s against %s with cosign and openssl\n' \
  "$signature_path" "$manifest_path"
