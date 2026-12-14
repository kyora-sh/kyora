#!/bin/bash
# runtime-smoke.sh <kyora command…>: one runtime against a real kyora cloud, with the login or KYORA_TOKEN it finds.
# version, help, create, exec with streamed output and an exit code, upload and download with a checksum, a
# terminal in a pty (raw mode, a resize, detach), Ctrl-C during an exec, delete. Prints one line per check and
# exits with the number that failed. Needs python3 for the pty. Creates one sandbox and removes it.
set -u
K=("$@")
[ ${#K[@]} -gt 0 ] || { echo "usage: runtime-smoke.sh <kyora command…>, e.g. runtime-smoke.sh node dist/kyora.js" >&2; exit 2; }
failed=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; failed=$((failed + 1)); }
work=$(mktemp -d)
id=""
cleanup() { [ -n "$id" ] && "${K[@]}" vms rm "$id" >/dev/null 2>&1; rm -rf "$work"; }
trap cleanup EXIT

out=$("${K[@]}" --version 2>&1) && [ -n "$out" ] && ok "version: $out" || bad "version: $out"
"${K[@]}" --help >"$work/help" 2>&1 && grep -q "kyora vms" "$work/help" && ok "help" || bad "help: $(head -3 "$work/help")"
"${K[@]}" no-such-command >/dev/null 2>&1; code=$?; [ $code != 0 ] && ok "unknown command exits $code" || bad "unknown command exits 0"

id=$("${K[@]}" vms create "smoke-$(date +%s)-$$" --ttl 20m 2>"$work/create.err" | tail -1)
case "$id" in sb_*) ok "create: $id" ;; *) bad "create: $id $(cat "$work/create.err")"; exit $failed ;; esac

# output streams line by line, and the remote exit code comes back
start=$(date +%s)
"${K[@]}" vms exec "$id" -- sh -c 'for i in 1 2 3 4 5; do echo "line $i"; sleep 1; done; echo err >&2; exit 7' 2>"$work/exec.err" | while IFS= read -r line; do echo "$(($(date +%s) - start)) $line"; done >"$work/exec.out"
code=${PIPESTATUS[0]}
[ "$code" = 7 ] && ok "exec exit code 7" || bad "exec exit code $code ($(cat "$work/exec.err"))"
lines=$(grep -c "line" "$work/exec.out")
first=$(head -1 "$work/exec.out" | cut -d' ' -f1); last=$(grep "line 5" "$work/exec.out" | cut -d' ' -f1)
[ "$lines" = 5 ] && [ $((last - first)) -ge 3 ] && ok "exec streamed 5 lines over $((last - first))s" || bad "exec output: $(tr '\n' '|' <"$work/exec.out")"
grep -q "^err$" "$work/exec.err" && ok "exec stderr" || bad "exec stderr: $(cat "$work/exec.err")"
# more than a pipe holds, all of it, before the process exits
n=$("${K[@]}" vms exec "$id" -- head -c 5000000 /dev/zero 2>/dev/null | wc -c | tr -d ' ')
[ "$n" = 5000000 ] && ok "exec piped 5000000 bytes" || bad "exec piped $n of 5000000 bytes"
n=$("${K[@]}" vms ls --json 2>/dev/null | python3 -c 'import json,sys; json.load(sys.stdin); print("ok")' 2>&1)
[ "$n" = ok ] && ok "ls --json through a pipe parses" || bad "ls --json through a pipe: $n"

# upload a directory and download it again, byte for byte
mkdir -p "$work/up/nested"
head -c 25000000 /dev/urandom >"$work/up/big.bin"
printf 'naïve ünïcode\n' >"$work/up/nested/text file.txt"
want=$(cd "$work/up" && find . -type f -print0 | sort -z | xargs -0 sha256sum)
"${K[@]}" vms push "$id" "$work/up" --dest /work/up --no-git >"$work/push.out" 2>&1 && ok "push" || bad "push: $(tail -3 "$work/push.out")"
remote=$("${K[@]}" vms exec "$id" -- sh -c 'cd /work/up && find . -type f -print0 | sort -z | xargs -0 sha256sum' 2>&1)
[ "$remote" = "$want" ] && ok "uploaded bytes match (sha256 in the VM)" || bad "uploaded sha256: $remote"
mkdir -p "$work/down"
"${K[@]}" vms pull "$id" /work/up --to "$work/down" >"$work/pull.out" 2>&1 && ok "pull" || bad "pull: $(tail -3 "$work/pull.out")"
got=$(cd "$work/down/up" 2>/dev/null && find . -type f -print0 | sort -z | xargs -0 sha256sum)
[ "$got" = "$want" ] && ok "downloaded bytes match" || bad "downloaded sha256: $got"

# a terminal in a pty: raw while attached, a resize reaches the VM, ~. detaches and puts the modes back
if command -v python3 >/dev/null; then
  report=$(TERM=xterm-256color python3 - "${K[@]}" vms shell "$id" <<'PY'
import fcntl, json, os, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
def modes():
    a = termios.tcgetattr(fd)
    return {"echo": bool(a[3] & termios.ECHO), "icanon": bool(a[3] & termios.ICANON), "isig": bool(a[3] & termios.ISIG), "opost": bool(a[1] & termios.OPOST)}
def size(rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.kill(pid, signal.SIGWINCH)
size(24, 80)
before = modes()
seen, raw, step, at = b"", None, 0, time.time()
deadline = time.time() + 60
while time.time() < deadline:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            seen += os.read(fd, 65536)
        except OSError:
            break
    if step == 0 and len(seen) > 0 and time.time() - at > 3:
        raw = modes(); size(31, 101); time.sleep(1.5); os.write(fd, b"stty size; echo MARK$((6*7))\r"); step, at = 1, time.time()
    elif step == 1 and b"MARK42" in seen:
        time.sleep(0.5); os.write(fd, b"\r~."); step = 2
_, status = os.waitpid(pid, 0)
text = seen.decode("utf-8", "replace")
print(json.dumps({"before": before, "raw": raw, "after": modes(), "code": os.waitstatus_to_exitcode(status), "resized": "31 101" in text, "ran": "MARK42" in text}))
PY
)
  echo "     pty: $report"
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]) or {}; sys.exit(0 if r.get("raw") and not r["raw"]["icanon"] and not r["raw"]["isig"] and not r["raw"]["opost"] and r["after"]==r["before"] and r["code"]==0 and r["resized"] and r["ran"] else 1)' "${report:-null}" 2>/dev/null \
    && ok "shell: raw mode, resize to 31x101 seen in the VM, ~. detach, modes restored" || bad "shell"
else bad "shell: no python3 for the pty"; fi

# Ctrl-C during an exec ends it with 130
"${K[@]}" vms exec "$id" -- sleep 60 >/dev/null 2>&1 &
pid=$!
sleep 6; kill -INT $pid; wait $pid; code=$?
[ $code = 130 ] && ok "Ctrl-C during exec exits 130" || bad "Ctrl-C during exec exits $code"

"${K[@]}" vms rm "$id" >"$work/rm.out" 2>&1 && { ok "rm"; id=""; } || bad "rm: $(cat "$work/rm.out")"
echo "smoke: $failed failed"
exit $failed
