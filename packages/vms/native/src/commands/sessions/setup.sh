set -u
want=$1 bin=$2 pkg=$3 version=$4 health=${5:-}
work=${KYORA_SESSION_WORK:-/work} dir=${KYORA_SESSION_DIR:-/tmp/kyora-session}
mkdir -p "$dir/control" "$dir/status"
mode=mapped
if [ "$want" = "$work" ]; then
  mode=same-path
elif [ -d "$want" ] && mountpoint -q "$want" 2>/dev/null; then
  mode=same-path
elif sudo -n mkdir -p "$want" 2>/dev/null && sudo -n mount --bind "$work" "$want" 2>/dev/null; then
  mode=same-path
fi
# the VM's own files under /work (HOME, cargo, the session's config) never go into a checkpoint
exclude=$(cd "$work" && git rev-parse --git-path info/exclude 2>/dev/null || echo .git/info/exclude)
case "$exclude" in /*) ;; *) exclude="$work/$exclude" ;; esac
mkdir -p "$(dirname "$exclude")"
for path in /.home/ /.cargo/ /.kyora-session/; do
  grep -qxF "$path" "$exclude" 2>/dev/null || printf '%s\n' "$path" >>"$exclude"
done
git -C "$work" config user.name >/dev/null || git -C "$work" config user.name "kyora session"
git -C "$work" config user.email >/dev/null || git -C "$work" config user.email "session@kyora.invalid"
export PATH="$HOME/.local/bin:$PATH"
have=$("$bin" --version 2>/dev/null | head -n 1 || true)
need=1
if [ -n "$have" ]; then
  if [ -z "$version" ]; then need=0; else case "$have" in "$version"*|*" $version"*|*"v$version"*) need=0 ;; esac; fi
fi
if [ "$need" = 1 ]; then
  command -v npm >/dev/null 2>&1 || { echo "this image has neither $bin${version:+ $version} nor npm to install it with; pick an image with node (e.g. --image node)" >&2; exit 3; }
  echo "installing $pkg${version:+@$version}" >&2
  npm install -g --prefix "$HOME/.local" --no-fund --no-audit --loglevel=error "$pkg${version:+@$version}" >&2 || { echo "npm could not install $pkg (the sandbox needs network registries)" >&2; exit 3; }
  "$bin" --version >/dev/null 2>&1 || { echo "$bin does not run after installing $pkg" >&2; exit 3; }
fi
# the broker has to be reachable: in network registries, only through the machine's egress proxy
if [ -n "$health" ] && ! curl -fsS -m 20 -o /dev/null "$health" 2>/dev/null; then
  echo "the VM can't reach kyora cloud at $health; the machine's egress proxy needs KYORA_VMS_PROXY_PLATFORM set to that host" >&2
  exit 4
fi
echo "mode=$mode"
