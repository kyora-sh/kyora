set -u
dir=${KYORA_SESSION_DIR:-/tmp/kyora-session}
export PATH="$HOME/.local/bin:$PATH"
mkdir -p "$dir/control" "$dir/status"
cd "$KYORA_SESSION_CWD" || { echo "kyora session: $KYORA_SESSION_CWD is not there" >&2; exit 3; }
repo=$(git rev-parse --show-toplevel)
gitdir=$(git -C "$repo" rev-parse --absolute-git-dir)
branch=$KYORA_SESSION_BRANCH base=$KYORA_SESSION_BASE every=${KYORA_CHECKPOINT_S:-600}
ref=refs/kyora/checkpoint limit=${KYORA_CHECKPOINT_MAX_BYTES:-90000000} min_report=${KYORA_REPORT_MIN_S:-60}
seq=0 agent=starting agent_exit='' pid='' supervisor=running checkpoint='' checkpoint_at='' note='' report='' final='' taken=''
exported_size=0 exported_convo='' exported_checkpoint='' exported='' reported_size=0 last_report=0 tick=${KYORA_SESSION_TICK_S:-2}
keep_s=${KYORA_EXPORT_KEEP_S:-300} keep_max=${KYORA_EXPORT_KEEP_MAX:-6}
# what a supervisor before this one left half built
rm -rf "$dir"/tmp-export.* "$dir/checkpoint.tar"
# the export generation: past whatever a supervisor before this one left; and the one the status state names
gen=0
for d in "$dir"/export.[0-9]*; do
  n=${d##*/export.}
  case "$n" in ''|*[!0-9]*) continue ;; esac
  if [ "$n" -gt "$gen" ]; then gen=$n; fi
done
named=$(sed -n 's/^export=//p' "$dir/status/state" 2>/dev/null)
case "$named" in ''|*[!0-9]*) named=0 ;; esac
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# git for the supervisor's own work: none of the repo's hooks, no fsmonitor, nothing signed
g() { git -C "$repo" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c commit.gpgSign=false "$@"; }
transcript_size() {
  local n
  n=$(wc -c 2>/dev/null <"$HOME/$KYORA_SESSION_FILE" | tr -d ' ')
  echo "${n:-0}"
}
# what an export of the conversation would hold, in short: the transcript's size and the bytes beside it (subagents)
conversation() {
  local extra=0
  if [ -n "${KYORA_SESSION_EXTRA:-}" ] && [ -d "$HOME/$KYORA_SESSION_EXTRA" ]; then
    extra=$(find "$HOME/$KYORA_SESSION_EXTRA" -type f -exec cat {} + 2>/dev/null | wc -c | tr -d ' ')
  fi
  echo "$(transcript_size):${extra:-0}"
}
state() {
  local tip head
  tip=$(git -C "$repo" rev-parse -q --verify "$branch" 2>/dev/null || true)
  head=$(git -C "$repo" symbolic-ref -q HEAD 2>/dev/null || echo detached)
  printf 'seq=%s\nagent=%s\nagent_exit=%s\npid=%s\nsupervisor=%s\nstarted=%s\nupdated=%s\nbase=%s\ntip=%s\nhead=%s\ncheckpoint=%s\ncheckpoint_at=%s\ntranscript_bytes=%s\nnote=%s\nreport=%s\nexport=%s\nfinal=%s\n' \
    "$seq" "$agent" "$agent_exit" "$pid" "$supervisor" "$started" "$(now)" "$base" "$tip" "$head" "$checkpoint" "$checkpoint_at" "$(transcript_size)" "$note" "$report" "$([ "$gen" -gt 0 ] && echo "$gen")" "$final"
}
status() {
  # replaced by a rename; on a disk too full for the copy, written in place (better than not at all)
  if ! { state >"$dir/status/state.tmp" && mv -f "$dir/status/state.tmp" "$dir/status/state"; } 2>/dev/null; then
    rm -f "$dir/status/state.tmp"
    state >"$dir/status/state" 2>/dev/null || return 0
  fi
  # the generation the state named until now is out of date for readers from here on
  if [ "$named" != "$gen" ]; then
    if [ "$named" -gt 0 ]; then date +%s >"$dir/retired.$named"; fi
    named=$gen
  fi
  prune
}
# what the agent is in the middle of, if anything: a checkpoint then waits rather than snapshot it half done
in_progress() {
  local what
  for what in MERGE_HEAD:merge CHERRY_PICK_HEAD:cherry-pick REVERT_HEAD:revert; do
    [ -e "$gitdir/${what%%:*}" ] && { echo "${what#*:}"; return 0; }
  done
  if [ -d "$gitdir/rebase-merge" ] || [ -d "$gitdir/rebase-apply" ]; then echo rebase; return 0; fi
  [ -n "$(git -C "$repo" ls-files -u 2>/dev/null | head -n 1)" ] && { echo "conflict resolution"; return 0; }
  return 1
}
# $1: what it is for; $2: "final" for the last one, which is taken even mid-merge (the throwaway index and
# commit-tree never touch what the agent is in the middle of); `taken` says whether it was, or why not
checkpoint() {
  local last=${2:-} op tip prev tree index new parents what=$1
  taken=
  # only on the session's branch: work the agent put on a branch of its own stays where it is
  if [ "$(git -C "$repo" symbolic-ref -q HEAD 2>/dev/null)" != "$branch" ]; then
    note="HEAD is not on $branch; checkpoints wait for it"
    taken="HEAD is not on $branch"
    return 0
  fi
  if op=$(in_progress); then
    if [ -z "$last" ]; then
      note="a $op is in progress; checkpoints wait for it"
      taken="a $op is in progress"
      return 0
    fi
    what="$what, in the middle of a $op"
  fi
  note=
  tip=$(g rev-parse -q --verify "$branch^{commit}" 2>/dev/null) || { taken="$branch has no commit"; return 0; }
  # before the first checkpoint, the snapshot the session started from is the one the laptop has
  prev=$(g rev-parse -q --verify "$ref^{commit}" 2>/dev/null || echo "$base")
  # the working tree as a tree, through a copy of the agent's index: the agent's own is never written
  index=$(mktemp "$dir/index.XXXXXX") || { taken="no room for a throwaway index"; return 0; }
  cp "$gitdir/index" "$index" 2>/dev/null || rm -f "$index"
  if ! GIT_INDEX_FILE=$index g add -A >/dev/null 2>&1 || ! tree=$(GIT_INDEX_FILE=$index g write-tree 2>/dev/null); then
    rm -f "$index"
    taken="the working tree could not be written as a tree"
    return 0
  fi
  rm -f "$index"
  if [ -n "$prev" ] && [ "$(g rev-parse "$prev^{tree}")" = "$tree" ] && { [ "$prev" = "$tip" ] || g merge-base --is-ancestor "$tip" "$prev"; }; then
    new=$prev
  elif [ "$(g rev-parse "$tip^{tree}")" = "$tree" ] && { [ -z "$prev" ] || g merge-base --is-ancestor "$prev" "$tip"; }; then
    # everything is committed: the branch's tip is the checkpoint
    new=$tip
  else
    # on top of the tip, and of the last checkpoint when the tip doesn't contain it, so the laptop always fast-forwards
    parents="-p $tip"
    if [ -n "$prev" ] && ! g merge-base --is-ancestor "$prev" "$tip"; then parents="$parents -p $prev"; fi
    new=$(g commit-tree "$tree" $parents -m "kyora checkpoint: $what" 2>/dev/null) || { taken="commit-tree failed"; return 0; }
  fi
  if [ "$new" != "$prev" ] || ! g rev-parse -q --verify "$ref" >/dev/null 2>&1; then
    g update-ref -m "kyora checkpoint: $what" "$ref" "$new" >/dev/null 2>&1 || { taken="update-ref failed"; return 0; }
  fi
  if [ "$new" != "$checkpoint" ]; then checkpoint=$new checkpoint_at=$(now); fi
  taken=yes
}
# whether the current generation already holds everything: the same checkpoint, the conversation as long
current() {
  [ "$gen" -gt 0 ] && [ -d "$dir/export.$gen" ] && [ "$checkpoint" = "$exported_checkpoint" ] && [ "$(conversation)" = "$exported_convo" ]
}
# a new export generation, all or nothing: built aside, complete with its manifest, then renamed into
# place under a name never used before (a rename onto an existing directory would move it inside
# instead). Any step that fails (a full disk, say) leaves nothing behind, says why in `exported`, and
# returns non-zero: a generation is never missing its bundle or its conversation.
export_now() {
  local tmp="$dir/tmp-export.$$" rel prev=$gen n=$((gen + 1)) size convo
  exported=
  rm -rf "$tmp"
  mkdir -p "$tmp/home" || { export_failed "there was no room to build it"; return 1; }
  if [ -n "$checkpoint" ] && [ "$checkpoint" != "$base" ]; then
    g bundle create "$tmp/history.bundle" "$base..$ref" >/dev/null 2>&1 || { export_failed "the bundle of its commits could not be written"; return 1; }
  fi
  size=$(transcript_size) convo=$(conversation)
  for rel in "$KYORA_SESSION_FILE" "${KYORA_SESSION_EXTRA:-}"; do
    [ -n "$rel" ] && [ -e "$HOME/$rel" ] || continue
    { mkdir -p "$tmp/home/$(dirname "$rel")" && cp -a "$HOME/$rel" "$tmp/home/$rel"; } 2>/dev/null || { export_failed "the conversation could not be copied"; return 1; }
  done
  while [ -e "$dir/export.$n" ]; do n=$((n + 1)); done
  gen=$n
  if ! { state >"$tmp/state" && (cd "$tmp" && find . -type f ! -name manifest | LC_ALL=C sort | while IFS= read -r f; do printf '%s %s\n' "$(wc -c <"$f" | tr -d ' ')" "${f#./}"; done) >"$tmp/manifest" && mv "$tmp" "$dir/export.$n"; } 2>/dev/null; then
    gen=$prev
    export_failed "its files could not be written"
    return 1
  fi
  exported_size=$size exported_convo=$convo exported_checkpoint=$checkpoint
  # the one it replaced, if the status state never named it: no reader can have been told about it
  if [ "$prev" -gt 0 ] && [ "$prev" != "$named" ]; then echo 0 >"$dir/retired.$prev"; fi
  prune
  return 0
}
export_failed() {
  rm -rf "$dir/tmp-export.$$"
  exported=$1
  note="the export failed: $1"
}
# generations two or more behind that are out of date for keep_s, and past keep_max the oldest of the
# rest; never the one the status state names, one it named within keep_s, or the newest two
prune() {
  local f k at t count
  t=$(date +%s)
  for f in "$dir"/retired.*; do
    [ -e "$f" ] || continue
    k=${f##*/retired.}
    case "$k" in ''|*[!0-9]*) continue ;; esac
    [ "$k" -lt $((gen - 1)) ] || continue
    at=$(cat "$f" 2>/dev/null || echo "$t")
    [ $((t - at)) -ge "$keep_s" ] || continue
    rm -rf "$dir/export.$k"
    rm -f "$f"
  done
  count=0
  for f in "$dir"/export.[0-9]*; do [ -d "$f" ] && count=$((count + 1)); done
  [ "$count" -gt "$keep_max" ] || return 0
  for k in $(for f in "$dir"/export.[0-9]*; do echo "${f##*/export.}"; done | sort -n); do
    [ "$count" -gt "$keep_max" ] || break
    case "$k" in ''|*[!0-9]*) continue ;; esac
    if [ "$k" = "$named" ] || [ "$k" -ge $((gen - 1)) ]; then continue; fi
    # one the state named within keep_s stays, cap or not: a reader may have been told about it
    at=$(cat "$dir/retired.$k" 2>/dev/null || echo 0)
    if [ "$at" != 0 ] && [ $((t - at)) -lt "$keep_s" ]; then continue; fi
    rm -rf "$dir/export.$k"
    rm -f "$dir/retired.$k"
    count=$((count - 1))
  done
}
# a stop that couldn't export (a full disk): everything but the generation the state names and the newest whole one goes, so the state saying why fits
make_room() {
  local f k
  rm -rf "$dir"/tmp-export.* "$dir/checkpoint.tar"
  for f in "$dir"/export.[0-9]*; do
    k=${f##*/export.}
    if [ "$k" != "$named" ] && [ "$k" != "$gen" ]; then rm -rf "$f" "$dir/retired.$k"; fi
  done
}
# a PUT of the checkpoint report: its HTTP status (000 when kyora cloud wasn't reached)
put() {
  local code
  code=$(curl -sS -m "$1" -o /dev/null -w '%{http_code}' -X PUT "$KYORA_SESSION_API/checkpoint?commit=$checkpoint$2" -H "authorization: Bearer $KYORA_SESSION_TOKEN" "${@:3}" 2>/dev/null) || true
  echo "${code:-000}"
}
report() {
  # kyora cloud keeps the last checkpoint (commits and transcript), so a VM that dies loses nothing
  [ -n "${KYORA_SESSION_API:-}" ] || return 0
  local tar="$dir/checkpoint.tar" size code
  rm -f "$tar"
  # the size that counts is the tar's own, headers and padding included
  if [ "$gen" -eq 0 ] || ! tar -C "$dir/export.$gen" -cf "$tar" . 2>/dev/null; then
    rm -f "$tar"
    report="the checkpoint could not be packed at $(now)"
    return 0
  fi
  size=$(wc -c <"$tar" | tr -d ' ')
  if [ "${size:-0}" -le "$limit" ]; then code=$(put 300 "" -H "content-type: application/x-tar" --data-binary @"$tar"); else code=413; fi
  rm -f "$tar"
  if [ "$code" = 413 ]; then
    code=$(put 30 "&tooLarge=1")
    case "$code" in 2??) report="checkpoint $checkpoint is too large for kyora cloud to keep ($size bytes); it keeps the last one that fit" ;; *) report="checkpoint $checkpoint is too large for kyora cloud to keep ($size bytes), and reporting that failed (HTTP $code)" ;; esac
  else
    case "$code" in 2??) report="stored at $(now)" ;; *) report="reporting checkpoint $checkpoint to kyora cloud failed (HTTP $code) at $(now)" ;; esac
  fi
  reported_size=$exported_size last_report=$(date +%s)
}
# the agent and what it runs (its process group): SIGINT first, as a person at its terminal would, TERM after 30 s
stop_agent() {
  [ -n "$pid" ] || return 0
  kill -INT -- "-$pid" 2>/dev/null || kill -INT "$pid" 2>/dev/null
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  agent_exit=$? agent=stopped pid=
}
finish() {
  local exported_ok=no
  stop_agent
  checkpoint "the session stopped" final
  supervisor=stopped
  # nothing new since the current generation: it is the last export; else a new one, whole or not at all
  if current || export_now; then exported_ok=yes; fi
  # the laptop destroys the sandbox only on done: the last checkpoint made, and in an export whole
  if [ "$taken" != yes ]; then
    final="skipped: $taken"
  elif [ "$exported_ok" != yes ]; then
    final="skipped: the export failed ($exported)"
  else
    final=done
  fi
  [ "$exported_ok" = yes ] || make_room
  status
  # kyora cloud keeps only a whole export: a failed one is never reported
  if [ "$exported_ok" = yes ]; then report; fi
  status
  exit 0
}
trap finish TERM HUP

# job control just for the start: a background job of a shell without it ignores SIGINT (and can't trap
# it), so a stop's INT would never reach the agent; with it the agent gets a process group of its own
set -m
"$@" </dev/null &
pid=$! agent=running
set +m
status
next=$(( $(date +%s) + every ))
while :; do
  if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid"
    agent_exit=$? agent=exited pid=
    checkpoint "the agent finished (exit $agent_exit)"
    if export_now; then report; fi
  fi
  # every sync asked for since the last round, answered by one export: the highest number is what the state says
  asked=0
  for request in "$dir"/control/sync-*; do
    [ -e "$request" ] || continue
    n=${request##*/sync-}
    rm -f "$request"
    case "$n" in ''|*[!0-9]*) continue ;; esac
    if [ "$n" -gt "$asked" ]; then asked=$n; fi
  done
  if [ "$asked" -gt 0 ]; then
    checkpoint "synced to the laptop"
    if [ "$asked" -gt "$seq" ]; then seq=$asked; fi
    # nothing new since the current generation (the same checkpoint, the conversation as long): it answers this one too
    if ! current; then export_now; fi
    status
  fi
  if [ -e "$dir/control/stop" ]; then
    rm -f "$dir/control/stop"
    finish
  fi
  if [ "$(date +%s)" -ge "$next" ]; then
    before=$checkpoint
    checkpoint "periodic"
    # new commits, or a conversation that moved on without any (no more often than min_report)
    if [ "$checkpoint" != "$before" ] || { [ "$(transcript_size)" != "$reported_size" ] && [ $(( $(date +%s) - last_report )) -ge "$min_report" ]; }; then
      if export_now; then report; fi
    fi
    next=$(( $(date +%s) + every ))
  fi
  status
  sleep "$tick"
done
