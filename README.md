<p align="center">
  <a href="https://kyora.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
      <img src=".github/assets/logo-light.svg" alt="kyora" width="235" height="64">
    </picture>
  </a>
</p>

The kyora CLI runs commands in disposable VMs and lets you reconnect to interactive shells.

## First sandbox

On macOS or Linux:

```sh
curl -fsSL https://kyora.sh/install.sh | sh
```

In PowerShell on Windows (x64 or ARM64):

```powershell
irm https://kyora.sh/install.ps1 | iex
```

Both check the download against the release's checksums and put `kyora` in `~/.local/bin`. Set `KYORA_VERSION` to install one version. `kyora update` installs the newest.

npm has the same program:

```sh
npm install -g kyora  # or pnpm add -g kyora, bun add -g kyora
```

You can also run `deno run -A --no-config npm:kyora`, or on macOS and Linux `npx kyora` or `bunx kyora`. On Windows, a `kyora` that npm or pnpm installed works in Git Bash only, and `npx`, `pnpm dlx`, `bun add -g` and `bunx` don't work: use the script for PowerShell and cmd.

Run this from a directory you want to upload. Approve the login code in your browser.

```sh
kyora login
kyora vms run -- pwd
```

`kyora vms run` uploads the current directory to a fresh VM, streams the command's output, then destroys the VM. Here, `pwd` prints `/work`.

## Work in a named VM

| Command | Action |
| --- | --- |
| `kyora vms new dev` | Start a VM named `dev` and enter its shell. Press Enter, then `~.` to detach. |
| `kyora vms ls` | List your VMs. |
| `kyora vms push dev` | Upload the current directory to `/work`. |
| `kyora vms exec dev -- find .` | List the files and directories under `/work`. |
| `kyora vms attach dev` | Reconnect to the same shell. |
| `kyora vms rm dev` | Destroy the VM. |

For the full command list, see `kyora --help`, `kyora vms --help` or the [docs](https://docs.kyora.sh).

## Pages and MCP

`kyora publish ./report` serves a directory as a private page. Use `--public` to make it public. `kyora mcp` exposes VM, storage and publishing tools over standard input and output. See the [CLI guide](packages/vms/cli/README.md).

## Repository layout

- `packages/vms/native` contains the kyora CLI, in Rust.
- [packages/vms/cli](packages/vms/cli/README.md) contains its npm package and its tests.
- [packages/switch/cli](packages/switch/cli/README.md) switches coding agent accounts.
- `packages/sdk/` contains the Go, Java, Python, Rust and TypeScript SDKs.
- `packages/shared/` contains hostname and usage libraries.

## Build and test

TypeScript packages (Bun 1.4.2)

```sh
bun install --frozen-lockfile
bunx turbo run build
bunx turbo run check-types
bunx turbo run test
```

Rust SDK (stable Rust)

```sh
cargo build -p kyora --locked
cargo test -p kyora --locked
cargo clippy -p kyora --all-targets --locked -- -D warnings
```

[Apache-2.0](LICENSE) · [NOTICE](packages/vms/cli/NOTICE)
