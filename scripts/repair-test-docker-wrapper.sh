#!/usr/bin/env bash
printf '%s\n' "$*" >> "$S/argv.log"
[[ -e "$S/passthrough" ]] && exec "$BASE" "$@"
state_of() { cat "$S/$1" 2>/dev/null || true; }
SCAN_ID=5555cccc6666; SECOND_APP_ID=ffff00001111
svc_of_id() { case "$1" in "$DB_ID") echo orbit-db ;; "$APP_ID"|"$SECOND_APP_ID") echo orbit-app ;; "$SCAN_ID") echo orbit-scanner ;; esac; }
id_of_svc() { case "$1" in orbit-db) echo "$DB_ID" ;; orbit-app) echo "$APP_ID" ;; orbit-scanner) echo "$SCAN_ID" ;; esac; }
# #2054: a fixture state of "stopped" is Docker's "exited"; the others (running, restarting, paused, created, dead) are Docker's own words.
docker_state() { case "$1" in stopped) echo exited ;; *) echo "$1" ;; esac; }
case "${1:-}" in
  ps)
    svc=''; all=0; want_status=''; fmt=''; project_filter=0
    args=("$@")
    for (( i = 1; i < ${#args[@]}; i++ )); do
      a="${args[$i]}"
      case "$a" in
        label=com.docker.compose.service=*) svc="${a##*=}" ;;
        label=com.docker.compose.project=*) project_filter=1 ;;
        -a|--all) all=1 ;;
        status=*) want_status="${a#status=}" ;;
        --format) fmt="${args[$((i + 1))]:-}" ;;
      esac
    done
    # One container line for `svc` (id $2), or nothing when the filters leave it out.
    ps_line() {
      local s="$1" id="$2" st ds out
      st="$(state_of "$s")"
      [[ -z "$st" ]] && return 0
      ds="$(docker_state "$st")"
      if [[ -n "$want_status" && "$ds" != "$want_status" ]]; then return 0; fi
      if [[ "$all" == 0 && "$ds" != running && "$ds" != restarting && "$ds" != paused ]]; then return 0; fi
      out="$fmt"
      out="${out//'{{.ID}}'/$id}"
      out="${out//'{{.Names}}'/repairtest-$s-1}"
      out="${out//'{{.Label "com.docker.compose.service"}}'/$s}"
      case "$ds" in
        running) out="${out//'{{.Status}}'/Up 2 hours}" ;;
        restarting) out="${out//'{{.Status}}'/Restarting (1) 3 seconds ago}" ;;
        paused) out="${out//'{{.Status}}'/Up 2 hours (Paused)}" ;;
        *) out="${out//'{{.Status}}'/Exited (1) 2 hours ago}" ;;
      esac
      out="${out//'{{.State}}'/$ds}"
      printf '%s\n' "$out"
    }
    if [[ -n "$svc" ]]; then
      if [[ "$want_status" == restarting && -e "$S/restarting-probe-fails" ]]; then printf "Cannot connect to the Docker daemon\n" >&2; exit 1; fi
      st="$(state_of "$svc")"
      [[ -z "$st" ]] && exit 0
      if [[ "$want_status" == restarting && -e "$S/multi-restarting" ]]; then printf '%s\n%s\n' "$(id_of_svc "$svc")" "ffff00001111"; exit 0; fi
      if [[ -n "$want_status" && "$(docker_state "$st")" != "$want_status" ]]; then exit 0; fi
      if [[ -z "$want_status" && "$all" == 0 && "$st" == stopped ]]; then exit 0; fi
      if [[ "$want_status" == exited || "$want_status" == created || "$want_status" == dead || "$want_status" == paused || "$fmt" == *'.State}}'* || "$fmt" == *'.Status}}'* || -e "$S/second-app" ]]; then
        [[ -n "$fmt" ]] || fmt='{{.ID}}'
        ps_line "$svc" "$(id_of_svc "$svc")"
        # #2054: a second application container, as a hook can make one appear between plan and start.
        if [[ "$svc" == orbit-app && -e "$S/second-app" ]]; then ps_line "$svc" "$SECOND_APP_ID"; fi
        exit 0
      fi
    elif [[ "$project_filter" == 1 && ( "$fmt" == *'.State}}'* || "$fmt" == *'.Status}}'* ) && "$*" != *working_dir* ]]; then
      for s in orbit-db orbit-app orbit-scanner; do ps_line "$s" "$(id_of_svc "$s")"; done
      exit 0
    fi
    ;;
  inspect)
    target="${!#}"; svc="$(svc_of_id "$target")"
    if [[ -n "$svc" ]]; then
      st="$(state_of "$svc")"
      if [[ -z "$st" ]]; then printf 'Error: No such object: %s\n' "$target" >&2; exit 1; fi
      case "$*" in
        *'{{.State.Status}}'*) docker_state "$st"; exit 0 ;;
        *'{{.State.Running}}'*) [[ "$st" == running || "$st" == restarting ]] && echo true || echo false; exit 0 ;;
        *'{{.State.Restarting}}'*) [[ "$st" == restarting ]] && echo true || echo false; exit 0 ;;
        # #2054: the image id a container was made from is known in every state; $S/app-image-id says another one.
        *'{{.Image}}'*) if [[ -e "$S/app-image-id" ]]; then cat "$S/app-image-id"; exit 0; fi; exec "$BASE" "$@" ;;
      esac
      if [[ "$st" != running ]]; then exit 1; fi
    fi
    ;;
  exec)
    for a in "$@"; do
      svc="$(svc_of_id "$a")"
      if [[ -n "$svc" ]]; then
        st="$(state_of "$svc")"
        if [[ "$st" == restarting ]]; then
          printf 'Error response from daemon: Container %s is restarting, wait until the container is running\n' "$a" >&2; exit 1
        fi
        if [[ "$st" != running ]]; then
          printf 'Error response from daemon: container %s is not running\n' "$a" >&2; exit 1
        fi
        if [[ "$*" == *pg_isready* && -e "$S/db-not-ready" ]]; then exit 1; fi
      fi
    done
    ;;
  volume)
    if [[ "${2:-}" == ls && -e "$S/volumes-vanished" ]]; then exit 0; fi
    ;;
  compose)
    # #1817: `compose ... exec -T orbit-app node /opt/orbit/cli/orbit.js mail-sending-status`. $S/mail-status is its stdout, $S/mail-status-exit its
    # exit status (default 0). Absent, the command does not exist (an older image) and exits 1; a stopped application cannot answer.
    if [[ "$*" == *mail-sending-status* ]]; then
      [[ "$(state_of orbit-app)" == running && -e "$S/mail-status" ]] || exit 1
      # #1834: $S/mail-status-after-secret-gone answers instead once .orbit-secrets/smtp-password is deleted: the re-check after the retirement.
      if [[ -e "$S/mail-status-after-secret-gone" && ! -e .orbit-secrets/smtp-password ]]; then cat "$S/mail-status-after-secret-gone"; exit 0; fi
      cat "$S/mail-status"
      exit "$(cat "$S/mail-status-exit" 2>/dev/null || echo 0)"
    fi
    # #2054: `config --services`, the service names the Compose file declares ($S/config-services replaces the default two; $S/config-services-fails
    # makes it fail with Docker's words on stderr).
    is_config_services=0
    for a in "$@"; do [[ "$a" == --services ]] && is_config_services=1; done
    if [[ "$is_config_services" == 1 ]]; then
      if [[ -e "$S/config-services-fails" ]]; then printf 'error while interpolating services\n' >&2; exit 1; fi
      if [[ -e "$S/config-services" ]]; then cat "$S/config-services"; else printf 'orbit-db\norbit-app\n'; fi
      exit 0
    fi
    is_up=0
    for a in "$@"; do [[ "$a" == up ]] && is_up=1; done
    if [[ "$is_up" == 1 ]]; then
      # #1817: what the stack's configuration says at each start (SMTP lines, overlay listed, secret present), in order.
      l=false; grep -q '^SMTP_' .env-orbit 2>/dev/null && l=true
      o=false; grep -q '^COMPOSE_FILE=.*docker-compose\.mail\.yml' .env-orbit 2>/dev/null && o=true
      sp=false; [[ -e .orbit-secrets/smtp-password ]] && sp=true
      printf '%s %s %s\n' "$l" "$o" "$sp" >> "$S/up-trace.log"
      if [[ -e "$S/up-fails" ]]; then cat "$S/up-stderr" >&2; exit 1; fi
      # #2054: `up` acts on the services it names (all of them when it names none), as Compose does with --no-deps; a stopped service whose
      # settings changed ($S/changed-<service>) is made again ($S/recreated-<service>), and --force-recreate does that to a running one too.
      recreate=0; [[ "$*" == *--force-recreate* ]] && recreate=1
      named=(); seen_up=0
      for a in "$@"; do
        if [[ "$seen_up" == 1 && "$a" != -* ]]; then named+=("$a"); fi
        [[ "$a" == up ]] && seen_up=1
      done
      if ((${#named[@]} == 0)); then
        if [[ -e "$S/config-services" ]]; then mapfile -t named < "$S/config-services"; else named=(orbit-db orbit-app); fi
      fi
      for svc in "${named[@]}"; do
        st="$(state_of "$svc")"
        if [[ "$st" == running && "$recreate" == 1 ]]; then printf recreated > "$S/$svc"; continue; fi
        [[ "$st" == running ]] && continue
        if [[ -n "$st" && -e "$S/changed-$svc" ]]; then : > "$S/recreated-$svc"; fi
        printf running > "$S/$svc"
      done
      exit 0
    fi
    ;;
esac
exec "$BASE" "$@"
