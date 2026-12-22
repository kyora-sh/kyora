---
"kyora": patch
---

`kyora vms push` and `kyora vms run` are stricter about the repository they send from:

- Untracked files in a nested repository or a submodule also stay here when the repository around it ignores them.
- Files behind a symlink that took a tracked directory's place stay here, as `git status` has them deleted.
- `--git` sends the history only when the git directory is the directory's own: its `.git`, or one that names it, as those of linked worktrees and submodules do.
- Objects a partial clone lacks are not fetched on the way: `--git` says how to get them.
