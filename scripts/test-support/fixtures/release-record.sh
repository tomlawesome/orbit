#!/bin/sh
# The shared release-record check (ai/agent-infra#261). The design is in
# SPEC.md; adoption is in README.md.
#
#   release-record.sh check --version <v> [--ref <commit>] (--steps <heading> | --steps-top)
#   release-record.sh policy --source <branch> --target <branch> --base <commit> --version <v> [--ref <commit>]
#
# Exit 0: allowed. 1: refused, every problem listed, one per line. 2: could not
# check (bad arguments, a tool failed or printed something unexpected, not
# enough history). Every line starts "release-record: ". Healthy: one line,
# "release-record: v1.2.3 is complete: ...". Needs git and standard tools
# (BusyBox is enough). Nothing read from the record, the guide, a file name or a
# commit message is run or used as an option or a pattern.
#
# Every awk step ends with a line that says it finished; its exit code 1 means
# "refused" and 0 "fine". Any other code, a missing end line or an output of the
# wrong shape is exit 2, never a pass. Output of git, wc, tr and cut that is
# used is checked the same way.

# shellcheck disable=SC2016  # the awk programs are single-quoted on purpose

set -f
LC_ALL=C
export LC_ALL
GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_REPLACE_OBJECTS

NL='
'
TAB=$(printf '\t')
GUIDE=docs/releasing.md
# The blank characters of SPEC.md section 3, point 8, as UTF-8 bytes in the
# order they stand there: awk compares bytes under LC_ALL=C. RECORD_AWK checks
# that all 44 arrive.
BLANKS=$(printf '%b' \
    '\0040,\0011,\0302\0240,\0302\0255,\0315\0217,\0330\0234,' \
    '\0341\0205\0237,\0341\0205\0240,\0341\0232\0200,\0341\0240\0216,\0342\0200\0200,\0342\0200\0201,' \
    '\0342\0200\0202,\0342\0200\0203,\0342\0200\0204,\0342\0200\0205,\0342\0200\0206,\0342\0200\0207,' \
    '\0342\0200\0210,\0342\0200\0211,\0342\0200\0212,\0342\0200\0213,\0342\0200\0214,\0342\0200\0215,' \
    '\0342\0200\0216,\0342\0200\0217,\0342\0200\0250,\0342\0200\0251,\0342\0200\0252,\0342\0200\0253,' \
    '\0342\0200\0254,\0342\0200\0255,\0342\0200\0256,\0342\0200\0257,\0342\0201\0237,\0342\0201\0240,' \
    '\0342\0201\0241,\0342\0201\0242,\0342\0201\0243,\0342\0201\0244,\0342\0240\0200,\0343\0200\0200,' \
    '\0343\0205\0244,\0357\0273\0277')
PROBS=''
TMPD=''
SENT='release-record-awk: finished'

# shellcheck disable=SC2329  # run by the EXIT trap
cleanup() {
    if [ -n "$TMPD" ]; then rm -rf "$TMPD"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

die2() {
    printf 'release-record: %s\n' "$1" >&2
    exit 2
}
usage() {
    die2 "usage: release-record.sh check --version <v> [--ref <commit>] (--steps <heading> | --steps-top); release-record.sh policy --source <branch> --target <branch> --base <commit> --version <v> [--ref <commit>]"
}
# qs TEXT: sets QV to TEXT made safe for a message: control characters become
# ?, at most 80 characters. Exit 2 if tr or cut did not do their work.
qs() {
    QV=$(printf '%s' "$1" | tr '\001-\037\177' '?' | cut -c1-80) || die2 "internal failure: tr or cut failed"
    _len=${#1}
    [ "$_len" -le 80 ] || _len=80
    [ "${#QV}" -eq "$_len" ] || die2 "internal failure: tr or cut gave the wrong text"
}
# prob TEXT: add a problem line (TEXT is already safe to print).
prob() { PROBS="$PROBS${PROBS:+$NL}release-record: $1"; }
# show_probs: print the problems, control characters made safe.
show_probs() {
    SAN=$(printf '%s\n' "$PROBS" | tr '\001-\011\013-\037\177' '?') || die2 "internal failure: tr failed"
    [ -n "$SAN" ] && [ "${#SAN}" -eq "${#PROBS}" ] || die2 "internal failure: tr gave the wrong text"
    printf '%s\n' "$SAN"
}
# is_hex VALUE: a full object id (40 or 64 lowercase hex characters).
is_hex() {
    case $1 in '' | *[!0-9a-f]*) return 1 ;; esac
    [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]
}
is_num() {
    case $1 in '' | *[!0-9]*) return 1 ;; esac
    return 0
}

# norm_version V: sets VER to X.Y.Z, or exit 2.
norm_version() {
    _v=$1
    case $_v in v*) _v=${_v#v} ;; esac
    _msg="the version must be X.Y.Z or vX.Y.Z, three numbers without leading zeros"
    case $_v in '' | *[!0-9.]*) die2 "$_msg" ;; esac
    _a=${_v%%.*}
    _r=${_v#*.}
    case $_v in *.*) ;; *) die2 "$_msg" ;; esac
    _b=${_r%%.*}
    case $_r in *.*) ;; *) die2 "$_msg" ;; esac
    _c=${_r#*.}
    for _p in "$_a" "$_b" "$_c"; do
        case $_p in '' | *[!0-9]* | 0?*) die2 "$_msg" ;; esac
    done
    VER=$_v
}
need_git() {
    _o=$(git rev-parse --git-dir 2> /dev/null) && [ -n "$_o" ] || die2 "this is not a git repository"
}
# resolve_commit NAME WHAT: prints the commit id, or exit 2.
resolve_commit() {
    case $1 in '' | -*) die2 "not a commit name I can use for $2" ;; esac
    _c=$(git rev-parse --verify --quiet "$1^{commit}" 2> /dev/null) || die2 "cannot find the commit given for $2"
    is_hex "$_c" || die2 "cannot find the commit given for $2"
    printf '%s\n' "$_c"
}
# tree_entry COMMIT PATH: sets TE_FOUND (0 or 1), TE_MODE, TE_TYPE, TE_ID. An
# error from git is exit 2; a path that is not there is TE_FOUND=0.
tree_entry() {
    _o=$(git ls-tree --full-tree "$1" -- "$2" 2> /dev/null) || die2 "git could not read $2 at the commit"
    TE_FOUND=0
    TE_MODE=''
    TE_TYPE=''
    TE_ID=''
    [ -n "$_o" ] || return 0
    case $_o in *"$NL"*) die2 "git gave an unexpected answer for $2" ;; esac
    _meta=${_o%%"$TAB"*}
    _pth=${_o#*"$TAB"}
    [ "$_pth" = "$2" ] || die2 "git gave an unexpected answer for $2"
    # shellcheck disable=SC2086  # globbing is off; the fields are mode, type, id
    set -- $_meta
    [ $# -eq 3 ] || die2 "git gave an unexpected answer for $2"
    is_num "$1" || die2 "git gave an unexpected answer"
    is_hex "$3" || die2 "git gave an unexpected answer"
    TE_FOUND=1
    TE_MODE=$1
    TE_TYPE=$2
    TE_ID=$3
}
# filesize FILE: sets FS_N, or exit 2.
filesize() {
    _n=$(wc -c < "$1") || die2 "internal failure: wc failed"
    # shellcheck disable=SC2086  # globbing is off
    set -- $_n
    is_num "${1-}" || die2 "internal failure: wc gave no number"
    FS_N=$1
}
# fetch_blob ID FILE: the blob to FILE with NUL turned into SOH (so the line
# checks see it), the size checked twice. Exit 2 on any failure.
fetch_blob() {
    _size=$(git cat-file -s "$1" 2> /dev/null) || die2 "git could not read a file of the commit"
    is_num "$_size" || die2 "git gave no size for a file of the commit"
    git cat-file blob "$1" > "$2.raw" 2> /dev/null || die2 "git could not read a file of the commit"
    filesize "$2.raw"
    [ "$FS_N" = "$_size" ] || die2 "git gave a file of the wrong size"
    tr '\000' '\001' < "$2.raw" > "$2" || die2 "internal failure: tr failed"
    filesize "$2"
    [ "$FS_N" = "$_size" ] || die2 "internal failure: tr gave the wrong text"
}
# awk_done RC OUT: checks an awk step. Sets AW_BODY (the output without the end
# line). Exit 2 unless the code is 0 or 1 and the end line is there.
awk_done() {
    case $1 in 0 | 1) ;; *) die2 "internal failure: awk exited with $1" ;; esac
    case $2 in
        *"$NL$SENT") AW_BODY=${2%"$NL$SENT"} ;;
        "$SENT") AW_BODY='' ;;
        *) die2 "internal failure: awk did not finish" ;;
    esac
}
# awk_problems RC: with code 1 the body must be problem lines, at least one.
awk_problems() {
    [ "$1" -eq 1 ] || return 0
    [ -n "$AW_BODY" ] || die2 "internal failure: awk refused without a reason"
    while IFS= read -r _l; do
        case $_l in 'release-record: '*) ;; *) die2 "internal failure: awk gave an unexpected line" ;; esac
    done << EOF
$AW_BODY
EOF
}

# ---- the guide ---------------------------------------------------------------
GUIDE_AWK='
function q(s) { return substr(s, 1, 80) }
function say(m) { print "release-record: " m; np++ }
function hasctl(s,   i) {
    for (i = 1; i <= nctl; i++) if (index(s, ctl[i]) > 0) return 1
    return 0
}
BEGIN {
    CR = sprintf("%c", 13); TAB = sprintf("%c", 9)
    blankre = "^[ " TAB "]*$"
    n = 0
    for (i = 1; i <= 31; i++) if (i != 9 && i != 10) ctl[++n] = sprintf("%c", i)
    ctl[++n] = sprintf("%c", 127); nctl = n
    top = (ENVIRON["RR_MODE"] == "top")
    head = ENVIRON["RR_HEAD"]
    target = "## " head
    state = top ? 1 : 0
    fch = ""
    gname = ENVIRON["RR_GUIDE"]
}
{
    line = $0
    if (length(line) > 0 && substr(line, length(line)) == CR) line = substr(line, 1, length(line) - 1)
    if (hasctl(line)) say(gname " line " NR ": a control character: remove it")
    s = line; k = 0
    while (k < 3 && substr(s, 1, 1) == " ") { s = substr(s, 2); k++ }
    c = substr(s, 1, 1)
    if (fch != "") {
        if (c == fch) {
            r = 0
            while (substr(s, r + 1, 1) == fch) r++
            if (r >= flen && substr(s, r + 1) ~ blankre) fch = ""
        }
        next
    }
    if ((c == "`" || c == "~") && substr(s, 1, 3) == c c c) {
        r = 0
        while (substr(s, r + 1, 1) == c) r++
        if (!(c == "`" && index(substr(s, r + 1), "`") > 0)) {
            fch = c; flen = r; fline = NR
            next
        }
    }
    if (top) {
        if (substr(line, 1, 3) == "## ") state = 2
    } else {
        if (line == target) { found++; state = (found == 1) ? 1 : 2; next }
        if (state == 1 && (substr(line, 1, 2) == "# " || substr(line, 1, 3) == "## ")) state = 2
    }
    if (state == 1) {
        if (line ~ /^[0-9]+\. /) { ns++; num[ns] = substr(line, 1, index(line, ".") - 1) }
        else if (line ~ /^[0-9]+[.)]([ \t]|$)/ || line ~ /^ [0-9]+[.)]([ \t]|$)/ || line ~ /^  [0-9]+[.)]([ \t]|$)/)
            say(gname " line " NR " looks like a step but is not: write steps as N. text in the first column, not " q(line))
    }
}
END {
    where = top ? "before the first ## line" : "under the heading ## " q(head)
    if (fch != "") say(gname ": close the code block that starts at line " fline)
    if (!top) {
        if (found == 0) say(gname " has no line \"## " q(head) "\": name the heading that holds the steps")
        else if (found > 1) say(gname " has the line \"## " q(head) "\" " found " times: the heading must match one line")
    }
    if (top || found == 1) {
        if (ns == 0) say(gname " has no numbered steps (\"1. text\" at the start of a line) " where)
        else for (i = 1; i <= ns; i++) if (num[i] "" != i "") {
            say("the steps of " gname " must be numbered 1 to " ns " in order: found " q(num[i]) " where " i " was expected")
            break
        }
    }
    if (np) { print "release-record-awk: finished"; exit 1 }
    print ns
    print "release-record-awk: finished"
    exit 0
}'

# ---- the record --------------------------------------------------------------
RECORD_AWK='
function trim(s) { sub("^" ws "+", "", s); sub(ws "+$", "", s); return s }
# blank(s, p): the length in bytes of the blank character at byte p, 0 if none.
function blank(s, p,   k) {
    for (k = 1; k <= 3; k++) if (substr(s, p, k) in isbl) return k
    return 0
}
# trimn(s): s without the blank characters at both ends.
function trimn(s,   p, e, k) {
    p = 1
    while ((k = blank(s, p)) > 0) p += k
    e = length(s)
    while (e >= p) {
        for (k = 1; k <= 3; k++) if (e - k + 1 >= p && (substr(s, e - k + 1, k) in isbl)) break
        if (k > 3) break
        e -= k
    }
    return substr(s, p, e - p + 1)
}
# hidden(s): 1 if s is "step <n>:" behind blanks and list, quote, heading or
# emphasis marks, or with other blanks than the plain form has.
function hidden(s,   p, k, c, r) {
    p = 1
    while (1) {
        k = blank(s, p)
        c = substr(s, p, 1)
        if (k == 0 && c != "" && index("-*+>#_`", c) > 0) k = 1
        if (k == 0 && c ~ /[0-9]/) {
            r = p
            while (substr(s, r, 1) ~ /[0-9]/) r++
            c = substr(s, r, 1)
            if (c == "." || c == ")") k = r - p + 1
        }
        if (k == 0) break
        p += k
    }
    if (tolower(substr(s, p, 4)) != "step") return 0
    p += 4
    r = p
    while ((k = blank(s, p)) > 0) p += k
    if (p == r) return 0
    r = p
    while (substr(s, p, 1) ~ /[0-9]/) p++
    if (p == r) return 0
    while (1) {
        k = blank(s, p)
        c = substr(s, p, 1)
        if (k == 0 && c != "" && index("*_`", c) > 0) k = 1
        if (k == 0) break
        p += k
    }
    return substr(s, p, 1) == ":"
}
function q(s) { return substr(s, 1, 80) }
function say(m) { print "release-record: " m; np++ }
function hasctl(s,   i) {
    for (i = 1; i <= nctl; i++) if (index(s, ctl[i]) > 0) return 1
    return 0
}
function evbad(ev,    low, i, nw, w, nx, s, r, words, j, inner) {
    if (ev == "") return "empty"
    low = tolower(ev)
    if (ev == "-" || ev == "..." || low == "none" || low ~ /^x+$/) return "placeholder"
    nw = split("todo tbd tbc n/a", words, " ")
    for (i = 1; i <= nw; i++) {
        w = words[i]
        if (substr(low, 1, length(w)) == w) {
            nx = substr(low, length(w) + 1, 1)
            if (nx == "" || nx !~ /[a-z0-9]/) return "placeholder"
        }
    }
    s = ev
    while ((i = index(s, "<")) > 0) {
        r = substr(s, i + 1)
        j = index(r, ">")
        if (j > 0) {
            inner = substr(r, 1, j - 1)
            if (substr(r, 1, 1) ~ /[A-Za-z]/ || inner ~ /^\.+$/) return "template"
        }
        s = r
    }
    return ""
}
function stepline(l,    c, num, rest, st, ev, why) {
    c = index(l, ":")
    num = substr(l, 6, c - 6)
    rest = trimn(substr(l, c + 1))
    seq[++nseq] = num
    cnt[num]++
    if (rest == "after-merge" || substr(rest, 1, 12) == "after-merge:") { nafter++; return }
    if (substr(rest, 1, 11) == "after-merge") {
        say("step " q(num) ": after-merge is written alone or as after-merge: <text>, not " q(rest))
        return
    }
    if (substr(rest, 1, 5) == "done:") { st = "done"; ev = trimn(substr(rest, 6)) }
    else if (substr(rest, 1, 11) == "not-needed:") { st = "not-needed"; ev = trimn(substr(rest, 12)) }
    else {
        say("step " q(num) ": write done: <evidence>, not-needed: <decision> or after-merge (lowercase), not " q(rest))
        return
    }
    why = evbad(ev)
    if (why == "empty") say("step " q(num) ": " st ": needs text: write what was checked, or the decision and where it is recorded")
    else if (why == "placeholder") say("step " q(num) ": " st ": " q(ev) " is a placeholder: write what was checked, or the decision and where it is recorded")
    else if (why == "template") say("step " q(num) ": " st ": still holds a <...> from the template: fill it in")
}
function isblank(s) { return s ~ blankre }
BEGIN {
    TAB = sprintf("%c", 9); CR = sprintf("%c", 13); ws = "[ " TAB "]"
    blankre = "^[ " TAB "]*$"
    n = 0
    for (i = 1; i <= 31; i++) if (i != 9 && i != 10) ctl[++n] = sprintf("%c", i)
    ctl[++n] = sprintf("%c", 127); nctl = n
    nbl = split(ENVIRON["RR_BLANKS"], bls, ",")
    for (i = 1; i <= nbl; i++) isbl[bls[i]] = 1
    ver = ENVIRON["RR_VER"]; blob = ENVIRON["RR_BLOB"]; nsteps = ENVIRON["RR_STEPS"] + 0
    gok = ENVIRON["RR_GUIDE_OK"]; author = ENVIRON["RR_AUTHOR"]; msg = ENVIRON["RR_MSG"]
    gcom = ENVIRON["RR_GCOM"]; if (gcom == "") gcom = "<the commit that last changed docs/releasing.md>"
    rname = ENVIRON["RR_REC"]
    for (i = 1; i <= nsteps; i++) want[i] = 1
}
{
    line = $0
    if (length(line) > 0 && substr(line, length(line)) == CR) line = substr(line, 1, length(line) - 1)
    if (hasctl(line)) say(rname " line " NR ": a control character: remove it")
    if (line ~ /^version:/) { nver++; vval = trim(substr(line, 9)) }
    else if (line ~ /^guide-blob:/) { nblob++; bval = trim(substr(line, 12)) }
    else if (line ~ /^guide-commit:/) { ncom++; cval = trim(substr(line, 14)) }
    else if (line ~ /^Signed-off-by:/) { nso++; sval = trim(substr(line, 15)) }
    else if (tolower(substr(line, 1, 5)) == "step ") {
        if (line ~ /^step [0-9]+:/) stepline(line)
        else say("a line starting with step must be step <n>: done: <evidence>, step <n>: not-needed: <decision> or step <n>: after-merge, not " q(line))
    }
    else if (hidden(line)) say(rname " line " NR ": write step lines in the first column, without a list mark, not " q(line))
}
END {
    if (nbl != 44) exit 3  # the list of blank characters did not arrive whole
    if (nver != 1) say("version: must appear once at the start of a line (found " nver + 0 "): write version: v" ver)
    else if (vval != ver && vval != "v" ver) say("version: " q(vval) " is not this release: write version: v" ver)
    if (nblob != 1) say("guide-blob: must appear once at the start of a line (found " nblob + 0 "): write guide-blob: " blob)
    else if (blob != "") {
        if (bval !~ /^[0-9a-f]+$/ || (length(bval) != 40 && length(bval) != 64)) say("guide-blob: " q(bval) " is not a blob id: write guide-blob: " blob)
        else if (bval != blob) say("guide-blob: the guide changed after the record was written: read it again, then write guide-blob: " blob)
    }
    if (ncom != 1) say("guide-commit: must appear once at the start of a line (found " ncom + 0 "): write guide-commit: " gcom)
    else if (cval !~ /^[0-9a-f]+$/ || length(cval) < 7 || length(cval) > 64) say("guide-commit: " q(cval) " must be 7 to 64 lowercase hex characters: write guide-commit: " gcom)
    if (gok == "1") {
        sp = 0
        for (i = 1; i <= nsteps; i++) {
            if (cnt[i] == 0) { say("step " i ": missing: add a step " i " line"); sp++ }
            else if (cnt[i] > 1) { say("step " i ": written " cnt[i] " times: keep one"); sp++ }
        }
        for (k = 1; k <= nseq; k++) if (!(seq[k] in want) && !(seq[k] in rep)) {
            rep[seq[k]] = 1
            say("step " q(seq[k]) ": the guide has " nsteps " steps: remove this line"); sp++
        }
        if (!sp) for (k = 1; k <= nseq; k++) if (seq[k] "" != k "") {
            say("step lines are not in order: step " q(seq[k]) " comes where step " k " belongs")
            break
        }
    }
    if (nso != 1) say("Signed-off-by: must appear once at the start of a line (found " nso + 0 "): write Signed-off-by: <your name>")
    else if (sval == "" || index(sval, "@") || index(sval, "<") || index(sval, ">")) say("Signed-off-by: must be a name only, no address: " q(sval))
    else if (sval != author) say("Signed-off-by: " q(sval) " is not the author of the commit that last changed the record (" q(author) "): commit the record as the person who signs it, with the trailer Signed-off-by: " q(sval) ", or correct the name")
    else {
        ok = 0; pre = "Signed-off-by: " sval
        m = split(msg, ml, "\n")
        for (i = 1; i <= m; i++) if (substr(ml[i], length(ml[i])) == CR) ml[i] = substr(ml[i], 1, length(ml[i]) - 1)
        last = m
        while (last > 0 && isblank(ml[last])) last--
        first = last
        while (first > 1 && !isblank(ml[first - 1])) first--
        if (last > 0 && first > 1) for (i = first; i <= last; i++) {
            if (ml[i] == pre || substr(ml[i], 1, length(pre) + 2) == pre " <") ok = 1
            else if (ml[i] ~ /^[A-Za-z0-9-]+: / || (i > first && ml[i] ~ /^[ \t]/) || ml[i] ~ /^\(cherry picked from commit [0-9a-f]+\)$/) continue
            else { ok = 0; break }  # prose: not a trailer paragraph
        }
        if (!ok) say("Signed-off-by: the message of the commit that last changed the record must end with the trailer Signed-off-by: " q(sval) ", in a last paragraph that holds only trailers")
    }
    if (np) { print "release-record-awk: finished"; exit 1 }
    print nafter + 0
    print sval
    print "release-record-awk: finished"
    exit 0
}'

cmd_check() {
    unset a_version a_ref a_steps a_top
    while [ $# -gt 0 ]; do
        case $1 in
            --version) { [ $# -ge 2 ] && [ -z "${a_version+x}" ]; } || usage; a_version=$2; shift 2 ;;
            --ref) { [ $# -ge 2 ] && [ -z "${a_ref+x}" ]; } || usage; a_ref=$2; shift 2 ;;
            --steps) { [ $# -ge 2 ] && [ -z "${a_steps+x}" ]; } || usage; a_steps=$2; shift 2 ;;
            --steps-top) [ -z "${a_top+x}" ] || usage; a_top=1; shift ;;
            *) usage ;;
        esac
    done
    [ -n "${a_version+x}" ] || usage
    if [ -n "${a_top+x}" ]; then [ -z "${a_steps+x}" ] || usage; else [ -n "${a_steps+x}" ] || usage; fi
    if [ -n "${a_steps+x}" ] && [ -z "$a_steps" ]; then die2 "--steps needs a heading"; fi
    if [ -n "${a_ref+x}" ] && [ -z "$a_ref" ]; then die2 "--ref needs a commit"; fi
    norm_version "$a_version"
    need_git
    commit=$(resolve_commit "${a_ref:-HEAD}" "--ref") || exit 2
    rec=docs/releases/v$VER.md
    TMPD=$(mktemp -d) && [ -d "$TMPD" ] || { TMPD=''; die2 "cannot make a temporary folder"; }

    tree_entry "$commit" "$rec"
    if [ "$TE_FOUND" -ne 1 ]; then
        prob "$rec does not exist at this commit: write the release record there"
        show_probs
        exit 1
    fi
    if [ "$TE_MODE" != 100644 ] || [ "$TE_TYPE" != blob ]; then
        prob "$rec must be an ordinary file (not a symlink, a submodule or executable)"
        show_probs
        exit 1
    fi
    rec_id=$TE_ID

    # Who signed: the last commit that changed the record. A history cut at it
    # makes git name the cut commit as the author of everything.
    last=$(git -c log.showSignature=false log -1 --format=%H "$commit" -- "$rec" 2> /dev/null) || die2 "git could not read the history"
    is_hex "$last" || die2 "git could not find the commit that last changed $rec"
    shallow=$(git rev-parse --is-shallow-repository 2> /dev/null) || die2 "git could not say whether the history is complete"
    case $shallow in
        true)
            sf=$(git rev-parse --git-path shallow 2> /dev/null) || die2 "git could not find its shallow file"
            [ -n "$sf" ] || die2 "git could not find its shallow file"
            if [ -f "$sf" ]; then
                while IFS= read -r _l; do
                    [ "$_l" != "$last" ] || die2 "the history is cut at the commit that last changed $rec: fetch the full history and run it again"
                done < "$sf"
            fi
            ;;
        false) ;;
        *) die2 "git could not say whether the history is complete" ;;
    esac
    author=$(git -c log.showSignature=false log -1 --format=%an "$last" -- 2> /dev/null) || die2 "git could not read the author"
    [ -n "$author" ] || die2 "git gave no author name for the commit that last changed $rec"
    message=$(git -c log.showSignature=false log -1 --format=%B "$last" -- 2> /dev/null) || die2 "git could not read the commit message"

    # The guide.
    guide_ok=0
    nsteps=0
    bid=''
    gcommit=''
    tree_entry "$commit" "$GUIDE"
    if [ "$TE_FOUND" -ne 1 ]; then
        prob "$GUIDE does not exist at this commit: the record cannot be checked against it"
    elif [ "$TE_MODE" != 100644 ] || [ "$TE_TYPE" != blob ]; then
        prob "$GUIDE must be an ordinary file (not a symlink, a submodule or executable)"
    else
        bid=$TE_ID
        gcommit=$(git -c log.showSignature=false log -1 --format=%h "$commit" -- "$GUIDE" 2> /dev/null) || die2 "git could not read the guide's history"
        fetch_blob "$bid" "$TMPD/guide"
        if [ -n "${a_top+x}" ]; then mode=top; else mode=heading; fi
        gout=$(RR_MODE=$mode RR_HEAD=${a_steps-} RR_GUIDE=$GUIDE awk "$GUIDE_AWK" "$TMPD/guide")
        grc=$?
        awk_done "$grc" "$gout"
        awk_problems "$grc"
        if [ "$grc" -eq 0 ]; then
            is_num "$AW_BODY" && [ "$AW_BODY" -ge 1 ] || die2 "internal failure: awk gave no step count for the guide"
            guide_ok=1
            nsteps=$AW_BODY
        else
            PROBS="$PROBS${PROBS:+$NL}$AW_BODY"
        fi
    fi

    fetch_blob "$rec_id" "$TMPD/record"
    bout=$(RR_VER=$VER RR_BLOB=$bid RR_STEPS=$nsteps RR_GUIDE_OK=$guide_ok RR_REC=$rec RR_BLANKS=$BLANKS \
        RR_AUTHOR=$author RR_MSG=$message RR_GCOM=$gcommit awk "$RECORD_AWK" "$TMPD/record")
    brc=$?
    awk_done "$brc" "$bout"
    awk_problems "$brc"
    if [ "$brc" -eq 1 ]; then
        PROBS="$PROBS${PROBS:+$NL}$AW_BODY"
    fi
    if [ -n "$PROBS" ]; then
        show_probs
        exit 1
    fi
    # The success line is built only from checked values.
    [ "$guide_ok" -eq 1 ] || die2 "internal failure: the guide was not read"
    case $AW_BODY in *"$NL"*) ;; *) die2 "internal failure: awk gave the wrong answer for the record" ;; esac
    after=${AW_BODY%%"$NL"*}
    name=${AW_BODY#*"$NL"}
    is_num "$after" || die2 "internal failure: awk gave no count of steps after the merge"
    case $name in '' | *"$NL"*) die2 "internal failure: awk gave no name" ;; esac
    qs "$name"
    printf 'release-record: v%s is complete: %s steps, %s after the merge, signed off by %s\n' "$VER" "$nsteps" "$after" "$QV"
    exit 0
}

cmd_policy() {
    unset a_source a_target a_base a_version a_ref
    while [ $# -gt 0 ]; do
        case $1 in
            --source) { [ $# -ge 2 ] && [ -z "${a_source+x}" ]; } || usage; a_source=$2; shift 2 ;;
            --target) { [ $# -ge 2 ] && [ -z "${a_target+x}" ]; } || usage; a_target=$2; shift 2 ;;
            --base) { [ $# -ge 2 ] && [ -z "${a_base+x}" ]; } || usage; a_base=$2; shift 2 ;;
            --version) { [ $# -ge 2 ] && [ -z "${a_version+x}" ]; } || usage; a_version=$2; shift 2 ;;
            --ref) { [ $# -ge 2 ] && [ -z "${a_ref+x}" ]; } || usage; a_ref=$2; shift 2 ;;
            *) usage ;;
        esac
    done
    [ -n "${a_source+x}" ] && [ -n "${a_target+x}" ] && [ -n "${a_base+x}" ] && [ -n "${a_version+x}" ] || usage
    if [ -n "${a_ref+x}" ] && [ -z "$a_ref" ]; then die2 "--ref needs a commit"; fi
    norm_version "$a_version"

    case $a_source in
        release/*) ;;
        *)
            qs "$a_source"
            printf 'release-record: the source branch %s is not a release branch: nothing to check\n' "$QV"
            exit 0
            ;;
    esac
    need_git
    basec=$(resolve_commit "$a_base" "--base") || exit 2
    refc=$(resolve_commit "${a_ref:-HEAD}" "--ref") || exit 2
    mb=$(git merge-base "$basec" "$refc" 2> /dev/null) || die2 "no merge base between the base and the commit: fetch more history"
    is_hex "$mb" || die2 "no merge base between the base and the commit: fetch more history"
    rec=docs/releases/v$VER.md

    if [ "$a_target" != dev ]; then
        qs "$a_target"
        prob "the target branch must be dev, not $QV"
    fi
    if [ "$a_source" != "release/v$VER" ]; then
        qs "$a_source"
        prob "the source branch must be release/v$VER, not $QV"
    fi
    tree_entry "$basec" "$rec"
    if [ "$TE_FOUND" -eq 1 ]; then
        prob "$rec already exists on the base: one release merge request per release"
    fi
    diffout=$(git -c core.quotepath=false diff --name-only --no-renames --no-ext-diff --ignore-submodules=none "$mb" "$refc" -- 2> /dev/null) ||
        die2 "git could not list the changed files"
    have_rec=0
    while IFS= read -r p; do
        [ -n "$p" ] || continue
        if [ "$p" = CHANGELOG.md ] || [ "$p" = "$rec" ]; then
            [ "$p" != "$rec" ] || have_rec=1
            tree_entry "$refc" "$p"
            if [ "$TE_FOUND" -ne 1 ]; then
                prob "$p was deleted: a release merge request may only change it, not remove it"
            elif [ "$TE_MODE" != 100644 ] || [ "$TE_TYPE" != blob ]; then
                prob "$p must be an ordinary file (not a symlink, a submodule or executable)"
            fi
        else
            qs "$p"
            prob "$QV is changed: a release merge request may change only CHANGELOG.md and $rec"
        fi
    done << EOF
$diffout
EOF
    [ "$have_rec" -eq 1 ] || prob "$rec is not among the changes: add the release record"
    if [ -n "$PROBS" ]; then
        show_probs
        exit 1
    fi
    printf 'release-record: the release merge request for v%s changes only CHANGELOG.md and the record\n' "$VER"
    exit 0
}

[ $# -ge 1 ] || usage
cmd=$1
shift
case $cmd in
    check) cmd_check "$@" ;;
    policy) cmd_policy "$@" ;;
    *) usage ;;
esac
