#!/usr/bin/env bash
# Which public key a release verifier trusts (#1231, ruling 2026-11-27 and its
# amendment C). One rule, sourced by every script that verifies a release
# signature -- scripts/ci/verify-validation-evidence.sh,
# scripts/ci/verify-release-manifest.sh and scripts/ci/carry-previous-release.sh
# -- so it cannot drift into three copies. Source it; it runs nothing by itself.
#
# The rule:
#   - The release key is the committed cosign.pub at the repository root, and
#     nothing else. No variable can replace it.
#   - COSIGN_PUBLIC_KEY, once a way to name another key, is refused whenever it
#     is set at all, even empty: a CI/CD variable of that name would otherwise
#     sit there looking like it changed the trusted key (docs/releasing.md).
#   - A publish rehearsal (scripts/ci/publish-rehearsal.sh) names its throwaway
#     key in ORBIT_REHEARSAL_PUBLIC_KEY. That counts only beside
#     ORBIT_PUBLISH_REHEARSAL=true, exactly; the variable on its own, or beside
#     any other flag value, is refused rather than ignored, because it means
#     something is set up wrong.
#   - ORBIT_PUBLISH_REHEARSAL=true is honoured only when CI_PIPELINE_SOURCE is
#     exactly merge_request_event (amendment 2 F). Every other value, and an
#     unset or empty one, is refused: an allow-list, not a refusal of push
#     alone. A rehearsal runs in merge request pipelines only, every real
#     publication runs on a push, and GitHub's workflows run the verifiers with
#     no pipeline source at all, so none of them can be talked into trusting a
#     rehearsal key.
#   - ORBIT_PUBLISH_REHEARSAL=true without ORBIT_REHEARSAL_PUBLIC_KEY is
#     refused too: a rehearsal always names its own key.
#
# resolve_trusted_key <repository root>
#   On success sets trusted_key to the key file's path and returns 0. On a
#   refusal, or when the key file is not there, sets trusted_key_refusal to
#   the reason and returns 1, so each caller fails with its own prefix and exit
#   code: `resolve_trusted_key "$repo_root" || fail "$trusted_key_refusal"`.
#   It must run in the caller's shell, not in a command substitution.
#
# retired_key_name_ok <file name>
#   Returns 0 when the name is a bare file name ending .pub (no slash, no
#   leading dot, so never "." or ".."), the only shape a retired key in
#   cosign-retired/ may be named by.
# trusted_key and trusted_key_refusal are read by the sourcing script.
# shellcheck disable=SC2034
resolve_trusted_key() {
  local root="$1"
  trusted_key=""
  trusted_key_refusal=""
  if [[ -n "${COSIGN_PUBLIC_KEY+set}" ]]; then
    trusted_key_refusal="COSIGN_PUBLIC_KEY is set; it no longer names a key and is refused whenever it is set, even empty. The release key is the committed cosign.pub; docs/releasing.md: do not create any COSIGN_* variables. Remove it."
    return 1
  fi
  if [[ "${ORBIT_PUBLISH_REHEARSAL:-}" == "true" ]]; then
    if [[ "${CI_PIPELINE_SOURCE:-}" != "merge_request_event" ]]; then
      trusted_key_refusal="ORBIT_PUBLISH_REHEARSAL=true outside a merge request pipeline (CI_PIPELINE_SOURCE is '${CI_PIPELINE_SOURCE:-<unset>}'): a publish rehearsal runs only where CI_PIPELINE_SOURCE is merge_request_event, and everywhere else only the committed cosign.pub is trusted (docs/releasing.md)"
      return 1
    fi
    if [[ -z "${ORBIT_REHEARSAL_PUBLIC_KEY:-}" ]]; then
      trusted_key_refusal="ORBIT_PUBLISH_REHEARSAL=true without ORBIT_REHEARSAL_PUBLIC_KEY: a publish rehearsal names its own throwaway public key (docs/releasing.md)"
      return 1
    fi
    trusted_key="$ORBIT_REHEARSAL_PUBLIC_KEY"
  elif [[ -n "${ORBIT_REHEARSAL_PUBLIC_KEY+set}" ]]; then
    trusted_key_refusal="ORBIT_REHEARSAL_PUBLIC_KEY is set but ORBIT_PUBLISH_REHEARSAL is not true (it is '${ORBIT_PUBLISH_REHEARSAL:-<unset>}'): the rehearsal key counts only in a publish rehearsal, and is refused rather than ignored anywhere else (docs/releasing.md)"
    return 1
  else
    trusted_key="${root}/cosign.pub"
  fi
  if [[ ! -f "$trusted_key" ]]; then
    trusted_key_refusal="the validation public key is not at ${trusted_key}; the owner commits cosign.pub at the repository root (docs/releasing.md), and without it nothing can be verified"
    trusted_key=""
    return 1
  fi
  return 0
}

retired_key_name_ok() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.pub$ ]]
}
