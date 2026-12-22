---
"kyora": minor
---

`kyora` is now one native program: it starts faster and no longer needs Node.js, Bun or Deno. Commands, flags, output, exit codes, saved logins and settings stay the same.

- Install it without npm: `curl -fsSL https://kyora.sh/install.sh | sh`, or `irm https://kyora.sh/install.ps1 | iex` in PowerShell on Windows.
- `npm install -g kyora` installs the same program for macOS, Linux and Windows (x64). On Windows, npm's `kyora` works in Git Bash only: use the script for PowerShell and cmd.
- `kyora update` installs the newest version, whichever way you installed it.
- `import … from "kyora"` is gone: use [`@kyora-sh/sdk`](https://www.npmjs.com/package/@kyora-sh/sdk).
