<p align="center">
  <a href="https://kyora.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
      <img src=".github/assets/logo-light.svg" alt="kyora" width="248" height="64">
    </picture>
  </a>
</p>

<p align="center">The runtime for swarm scale: VMs, sessions and swarms for AI agents.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/kyora"><img src="https://img.shields.io/npm/v/kyora?color=000&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/kyora"><img src="https://img.shields.io/npm/dm/kyora?color=000" alt="npm downloads"></a>
  <a href="https://github.com/kyora-sh/kyora/actions/workflows/ci.yml"><img src="https://github.com/kyora-sh/kyora/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/kyora-sh/kyora?color=000" alt="license"></a>
</p>

<p align="center">
  <a href="https://kyora.sh">Website</a> ·
  <a href="https://docs.kyora.sh">Docs</a> ·
  <a href="https://www.npmjs.com/package/kyora">npm</a>
</p>

The kyora command line: disposable VMs for builds and coding agents, sessions you can move to a VM and back, deploys, and logins you can swap between accounts. TypeScript; runs on Node.js, Bun and Deno.

Status: early development.

## Install

Requires Node.js 22.15 or later, or Bun 1.2.19 or later, on your PATH; the command uses Bun 1.3.3 or later when it is there, else Node.js. `kyora run` and `kyora tui` need Node.js 22.15 or Bun 1.3.14.

```sh
npm i -g kyora      # or: bun add -g kyora
kyora login
```

Without installing: `npx kyora`, `bunx kyora` or `deno run -A --no-config npm:kyora`. Nothing is read from the working directory's `.env` or `bunfig.toml` (under Bun from 1.3.3; an older one reads a `.env` regardless).

This installs `kyora`:

- `kyora vms`: disposable VMs. `kyora vms run -- cargo build` uploads your worktree, runs the command, streams its output and exits with its code; `new`, `ls`, `shell`, `exec`, `push`, `pull` and `images` cover the rest. See [packages/vms/cli](packages/vms/cli/README.md).
- `kyora detach` moves this repo's coding-agent conversation to a kyora VM and `kyora back` brings its commits and conversation home.
- `kyora image`, `kyora deploy` and `kyora top` manage images, deploys and live usage; `kyora login` signs in to kyora cloud.
- `kyora switch` hot-swaps coding-agent logins between accounts. See [packages/switch/cli](packages/switch/cli/README.md).
- `kyora run` and `kyora tui` start the kyora agent harness (below).

`kyora --help` lists them all. `kyora-vms`, the earlier name, is deprecated and still works: `kyora-vms <args>` is `kyora vms <args>`.

## The agent harness

kyora also ships its own agent harness: a recursive agent runtime in Rust whose Python REPL lets the model call itself from code, so one agent can fan a task out to many. On kyora VMs each of those agents gets its own machine, which takes recursive runs from a laptop to fleet scale. Design notes are in docs/.

Its binary is `kyora-harness`; `kyora run` and `kyora tui` hand off to it. Install it with:

```sh
cargo install --locked --git https://github.com/kyora-sh/kyora kyora-cli
```

Connect MCP servers through `[mcp.servers.<name>]` in `$KYORA_HOME/config.toml` (see docs/mcp.md). The TUI demo: `kyora tui --demo` (see docs/tui.md).

## Layout

- `packages/vms/cli`: `kyora` (and the deprecated `kyora-vms`);
- `packages/switch/cli`: `kyora-switch`;
- `packages/shared/usage` and `packages/shared/hostnames`: libraries the CLIs bundle;
- `crates/`: the agent harness (`crates/cli` builds `kyora-harness`).

## Build and test

The CLIs (Bun 1.4 or later):

```sh
bun install --frozen-lockfile
bunx turbo run build
bunx turbo run check-types
bunx turbo run test
```

The harness (Rust stable, see rust-toolchain.toml; Python 3.9+ for the REPL tests):

```sh
cargo build
cargo test
cargo clippy --workspace --all-targets --locked -- -D warnings
```

From a checkout, `CARGO_BUILD_JOBS=4 cargo run -p kyora-cli -- tui --demo` runs the TUI demo.

License: Apache-2.0, see LICENSE. `packages/vms/cli/NOTICE` names what the CLI bundles.
