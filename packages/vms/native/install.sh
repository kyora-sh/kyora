#!/bin/sh
# Installs the kyora CLI into ~/.local/bin:
#   curl -fsSL https://kyora.sh/install.sh | sh
# KYORA_VERSION=0.9.0 installs that version instead of the newest. Needs curl or wget, and no root.
set -eu

fail() {
  echo "kyora: $*" >&2
  exit 1
}

# curl without --retry: with it, 8.14 calls a missing file a success
fetch() {
  if command -v curl >/dev/null; then curl -fsSL --proto "$proto" "$1"
  elif command -v wget >/dev/null; then wget -qO- "$1"
  else fail "needs curl or wget"; fi
}

platform() {
  case "$(uname -sm)" in
    "Darwin arm64") echo aarch64-apple-darwin ;;
    # a shell under Rosetta says x86_64 on Apple silicon too
    "Darwin x86_64") if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then echo aarch64-apple-darwin; else echo x86_64-apple-darwin; fi ;;
    "Linux x86_64") echo x86_64-unknown-linux-musl ;;
    "Linux aarch64" | "Linux arm64") echo aarch64-unknown-linux-musl ;;
    MINGW* | MSYS* | CYGWIN*) fail "on Windows, run this in PowerShell: irm https://kyora.sh/install.ps1 | iex" ;;
    *) fail "there is no build for $(uname -sm)" ;;
  esac
}

# the newest CLI release: the repository's other packages have releases too, so it may be some pages down
newest() {
  page=1
  while :; do
    listed=$(fetch "$releases?per_page=100&page=$page") || fail "cannot look up the releases on GitHub, which allows 60 lookups an hour from one address; KYORA_VERSION=<version> needs none"
    found=$(printf '%s' "$listed" | tr ',{' '\n\n' | sed -n 's/^ *"tag_name": *"cli-v\([0-9]*\.[0-9]*\.[0-9]*\)".*/\1/p' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)
    if [ -n "$found" ]; then
      echo "$found"
      return
    fi
    case "$listed" in *'"tag_name"'*) page=$((page + 1)) ;; *) fail "found no release of the CLI" ;; esac
  done
}

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"
  elif command -v shasum >/dev/null; then shasum -a 256 "$1"
  else fail "needs sha256sum or shasum to check the download"; fi | cut -d ' ' -f 1
}

main() {
  releases=https://api.github.com/repos/kyora-sh/kyora/releases
  downloads=https://github.com/kyora-sh/kyora/releases/download
  proto='=https'
  # a local server that stands in for GitHub
  case "${KYORA_INSTALL_URL:-}" in
    "") ;;
    http://127.0.0.1:*) releases=$KYORA_INSTALL_URL downloads=$KYORA_INSTALL_URL/download proto='=http' ;;
    *) fail "KYORA_INSTALL_URL takes http://127.0.0.1:<port>" ;;
  esac

  archive=kyora-$(platform).tar.gz
  dir=$HOME/.local/bin
  if [ -L "$dir/kyora" ]; then fail "$dir/kyora is a link to $(readlink "$dir/kyora"), from another install: remove that first (npm rm -g kyora)"; fi
  version=${KYORA_VERSION:-}
  if [ -z "$version" ]; then version=$(newest); fi

  tmp=$(mktemp -d)
  fresh=$dir/.kyora-install-$$
  trap 'rm -rf "$tmp" "$fresh"' EXIT
  trap 'exit 1' HUP INT TERM
  echo "downloading kyora $version"
  for file in SHA256SUMS "$archive"; do
    fetch "$downloads/cli-v$version/$file" >"$tmp/$file" || fail "cannot download $file of kyora $version"
  done
  expected=$(awk -v name="$archive" '$2 == name { print $1 }' "$tmp/SHA256SUMS")
  if [ -z "$expected" ] || [ "$(sha256 "$tmp/$archive")" != "$expected" ]; then fail "$archive does not match its checksum in SHA256SUMS; nothing was installed"; fi

  tar -xzf "$tmp/$archive" -C "$tmp" kyora
  mkdir -p "$dir"
  # a rename at the end, so there is never half a program at its path
  cp "$tmp/kyora" "$fresh"
  chmod 755 "$fresh"
  "$fresh" --version >/dev/null || fail "kyora $version does not run on this machine; nothing was installed"
  mv -f "$fresh" "$dir/kyora"
  echo "kyora $version is installed: $dir/kyora"

  case ":$PATH:" in
    *":$dir:"*)
      first=$(command -v kyora || true)
      if [ "$first" != "$dir/kyora" ]; then echo "another kyora comes first on your PATH: $first"; fi
      ;;
    *) printf '%s is not on your PATH. Add this line to your shell profile:\n  export PATH="$HOME/.local/bin:$PATH"\n' "$dir" ;;
  esac
}

# at the very end: a download that breaks off runs nothing
main
