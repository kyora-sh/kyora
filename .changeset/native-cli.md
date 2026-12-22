---
"kyora": minor
---

`kyora` is now one native program: it starts faster and no longer needs Node.js, Bun or Deno. Commands, flags, output, exit codes, saved logins and settings stay the same.

- Install it without npm: `curl -fsSL https://kyora.sh/install.sh | sh`, or `irm https://kyora.sh/install.ps1 | iex` in PowerShell on Windows.
- `npm install -g kyora` installs the same program for macOS, Linux and Windows (x64). On Windows, npm's `kyora` works in Git Bash only, and not at all when Bun installed it: use the script for PowerShell and cmd.
- `kyora update` installs the newest version. For a kyora that belongs to a project, that pnpm 11 or newer installed, or that npx and the like fetched, it says what to run or update instead.
- `import … from "kyora"` is gone: use [`@kyora-sh/sdk`](https://www.npmjs.com/package/@kyora-sh/sdk).
