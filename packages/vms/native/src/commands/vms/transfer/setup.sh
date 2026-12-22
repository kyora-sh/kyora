set -eu
format=$1 head=$2 branch=$3 origin=$4
shift 4
import=.git/kyora-import
test -f "$import/history.bundle" || { echo "the history is not in $PWD/$import" >&2; exit 1; }
find .git -mindepth 1 -maxdepth 1 ! -name kyora-import -exec rm -rf {} +
if [ "$format" = sha1 ]; then set --; else set -- "--object-format=$format"; fi
git -c advice.defaultBranchName=false init --quiet --template= "$@" .
if [ -s "$import/shallow" ]; then cp "$import/shallow" .git/shallow; fi
git bundle unbundle "$import/history.bundle" >/dev/null
while read -r commit ref; do git update-ref "$ref" "$commit"; done <"$import/refs"
if [ -n "$branch" ]; then git symbolic-ref HEAD "$branch"; else git update-ref -m "checkout: moving from kyora vms to $head" --no-deref HEAD "$head"; fi
if [ -n "$origin" ]; then git remote add -- origin "$origin"; fi
git read-tree HEAD
if [ -s "$import/index" ]; then git update-index -z --index-info <"$import/index"; fi
if [ -s "$import/unstage" ]; then git update-index -z --force-remove --stdin <"$import/unstage"; fi
if [ -s "$import/skip-worktree" ]; then git update-index -z --skip-worktree --stdin <"$import/skip-worktree"; fi
git update-index -q --refresh >/dev/null || true
rm -rf "$import"
