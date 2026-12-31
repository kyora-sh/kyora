import { existsSync } from "node:fs"
import { chmod } from "node:fs/promises"
import { join } from "node:path"

/** puts the programs a release script may find into a directory, which is to be its whole PATH */
export async function installStandIns(dir: string, standIns: Record<string, string>) {
  for (const [name, text] of Object.entries(standIns)) {
    await Bun.write(join(dir, name), text)
    await chmod(join(dir, name), 0o755)
  }
}

/** throws unless every program, looked up as the script looks it up, is its stand-in, and the environment has nothing but PATH, HOME, the known names and no login */
export async function onlyStandIns(standIns: Record<string, string>, env: Record<string, string>, known: string[]) {
  for (const [name, text] of Object.entries(standIns)) {
    const found = Bun.which(name, { PATH: env.PATH })
    if (!found || (await Bun.file(found).text()) !== text) throw new Error(`refusing to start: ${name} is ${found ?? "not there"}, not the stand-in`)
  }
  const login = [
    ...Object.keys(env).filter((name) => !["PATH", "HOME", ...known].includes(name)),
    ...[".npmrc", ".pypirc", ".config/gh", ".gitconfig", ".git-credentials", ".netrc"].filter((file) => existsSync(join(env.HOME!, file))),
  ]
  if (login.length) throw new Error(`refusing to start with ${login.join(", ")}`)
}

export const HEAD = "0123456789abcdef0123456789abcdef01234567"
/** a package's name as a file's */
export const flat = (name: string) => name.replace("/", "+")

/**
 * npm, gh and git for the script, which finds no others: what exists is a file under $STATE, what they change is a line of
 * $STATE/log, what is only tried one of $STATE/dry, and every call of npm and git one of $STATE/calls. npm shows a version
 * once it is published, never when it is held, and from the second time it is asked when it is late. What has its tags
 * `latest` and `next` is in $STATE/newest.
 */
const NPM = `#!/bin/sh
PATH=/usr/bin:/bin
echo "npm $*" >> "$STATE/calls"
flat() { printf %s "$1" | tr / +; }
case $1 in
  view)
    [ "$3" = gitHead ] && { cat "$STATE/from/$(flat "$2")" 2>/dev/null || echo "$PUBLISHED_FROM"; exit 0; }
    [ "\${3%.*}" = dist-tags ] && [ -e "$STATE/names/$(flat "$2")" ] && { cat "$STATE/newest/$(flat "$2")" 2>/dev/null; exit 0; }
    tarball=$(printf %s "$2" | sed 's/^@//; s#/#-#; s/@/-/').tgz
    [ "$3" = version ] && [ -e "$STATE/late/$tarball.taken" ] && { rm "$STATE/late/$tarball.taken"; touch "$STATE/npm/$tarball"; echo "npm error code E404" >&2; exit 1; }
    [ "$3" = version ] && file=$STATE/npm/$(flat "$2") || file=$STATE/names/$(flat "$2")
    [ "$3" = version ] && [ -e "$STATE/npm/$tarball" ] && file=$STATE/npm
    [ -e "$file" ] || { echo "npm error code E404" >&2; exit 1; }
    echo found ;;
  publish)
    tarball=$(basename "$2")
    case "$*" in *--dry-run*) echo "$tarball" >> "$STATE/dry"; exit 0 ;; esac
    echo "npm publish $tarball" >> "$STATE/log"
    if [ -e "$STATE/late/$tarball" ]; then mv "$STATE/late/$tarball" "$STATE/late/$tarball.taken"
    elif [ ! -e "$STATE/held/$tarball" ]; then touch "$STATE/npm/$tarball"; fi ;;
esac
`
const GH = `#!/bin/sh
PATH=/usr/bin:/bin
case "$1 $2" in
  "release view") cat "$STATE/release" 2>/dev/null || { echo "release not found" >&2; exit 1; } ;;
  "release delete") echo "gh release delete $3" >> "$STATE/log"; rm "$STATE/release" ;;
  "release create")
    line="gh release create $3"; shift 3
    while [ "$1" != --title ]; do line="$line $(basename "$1")"; shift; done
    echo "$line" >> "$STATE/log" ;;
  *) echo public ;;
esac
`
const GIT = `#!/bin/sh
PATH=/usr/bin:/bin
echo "git $*" >> "$STATE/calls"
case $1 in
  ls-remote) cat "$STATE/tag" 2>/dev/null || true ;;
  rev-parse) echo ${HEAD} ;;
  *) echo "git $*" >> "$STATE/log" ;;
esac
`

export const NPM_RELEASE = { npm: NPM, gh: GH, git: GIT }
