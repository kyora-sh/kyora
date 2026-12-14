# kyora

Run commands in disposable VMs from your terminal.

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

The CLI uploads the current directory to a fresh VM. After `pwd` prints `/work`, the CLI destroys the VM.

## Work in a named VM

| Command | Action |
| --- | --- |
| `kyora vms new dev` | Start `dev` and enter its shell. Press Enter, then `~.` to detach. |
| `kyora vms ls` | List your VMs. |
| `kyora vms push dev` | Upload the current directory to `/work`. |
| `kyora vms exec dev -- find .` | List the files and directories under `/work`. |
| `kyora vms attach dev` | Reconnect to the same shell. |
| `kyora vms rm dev` | Destroy the VM. |

`kyora switch` serializes changes to saved accounts across runtimes. Only Bun can take the native lock for Grok’s login file. `kyora run` and `kyora tui` require Bun 1.3.14 or later or Node.js 22.15 or later. Bun versions before 1.3.3 load a local `.env` even with `--no-env-file`.

## Build an image

```sh
kyora image build ci-web --from gha-runner --file setup.sh --allow downloads.example.com
```

Repeat `--allow` for up to 32 hostnames or wildcard suffixes such as `'*.example.com'`. These hosts are available to the build alongside the package registries. Changing the list keeps the same image cache key.

`kyora --help` · `kyora vms --help` · [Docs](https://docs.kyora.sh) · [kyora.sh](https://kyora.sh)

Apache-2.0. The package includes `LICENSE` and `NOTICE`.
