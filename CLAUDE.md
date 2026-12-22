# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Commands

The Rust SDK:

```bash
cargo fmt -p kyora --check
cargo clippy -p kyora --all-targets --locked -- -D warnings
cargo test -p kyora --locked
cargo test -p kyora --locked --example sdk-conformance
```

The TypeScript CLIs (Bun workspaces under `packages/`, run with turbo):

```bash
bun install --frozen-lockfile
bunx turbo run build --concurrency=2
bunx turbo run check-types --concurrency=2
bunx turbo run test --concurrency=1
```

One file, or one test by name, from the package directory:

```bash
cd packages/switch/cli && bun test src/store.test.ts
cd packages/vms/cli && bun test src/config.test.ts -t "login"
```

Full builds and test runs are heavy. Run them in CI or a kyora VM (`kyora vms run -- cargo test -p kyora --locked`) rather than on a laptop.

## Bun

Use Bun, not Node.js: `bun <file>`, `bun test`, `bun build`, `bun install`, `bun run <script>`. Bun loads .env by itself; the CLIs run with `--no-env-file` where a stray .env must not leak in.

## Architecture

```
packages/sdk/rust         `kyora`, the async Rust API client
packages/vms/cli          `kyora` (bin; `kyora-vms` is its deprecated alias for `kyora vms`), plus a library export of the API client
packages/vms/native       the `kyora` CLI as one Rust binary, in progress and not published
packages/vms/shared       wire formats the CLI shares with kyora cloud: image chunks, deploy types, meter counters
packages/vms/image        the image builder the CLI uploads into a builder VM (`kyora vms image build`, also `kyora image build`)
packages/switch/cli       `kyora-switch`, also `kyora switch`
packages/shared/usage     engine quota state and live usage probing
packages/shared/hostnames egress hostname rules
packages/tooling          shared tsconfig
```

TypeScript tests sit next to their sources (`src/*.test.ts`) and run against in-process fakes of kyora cloud; none needs a kyora account.
