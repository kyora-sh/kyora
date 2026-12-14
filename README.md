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

Install with Node.js 22.15 or later or Bun 1.2.19 or later. The command prefers Bun 1.3.3 or later on your `PATH`, then Node.js, then older Bun.

```sh
npm install -g kyora  # or bun add -g kyora
```

You can also run `npx kyora`, `bunx kyora` or `deno run -A --no-config npm:kyora`.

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

## Agent harness

`kyora run` runs a task and `kyora tui` opens the terminal UI. Both require `kyora-harness` on your `PATH` and either Node.js 22.15 or later or Bun 1.3.14 or later. Deno lacks `process.execve`.

```sh
cargo install --locked --git https://github.com/kyora-sh/kyora kyora-cli
```

## Repository layout

- [packages/vms/cli](packages/vms/cli/README.md) contains the kyora CLI.
- [packages/switch/cli](packages/switch/cli/README.md) switches coding agent accounts.
- `packages/sdk/` contains the TypeScript and Python SDKs.
- `packages/shared/` contains hostname and usage libraries.
- `crates/` contains the Rust harness. See [docs/](docs/) for design notes.

## Build and test

TypeScript packages (Bun 1.4.2)

```sh
bun install --frozen-lockfile
bunx turbo run build
bunx turbo run check-types
bunx turbo run test
```

Rust harness (stable Rust, Python 3 for tests)

```sh
cargo build
cargo test
cargo clippy --workspace --all-targets --locked -- -D warnings
```

[Apache-2.0](LICENSE) · [NOTICE](packages/vms/cli/NOTICE)
