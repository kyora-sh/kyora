# kyora

Run commands in disposable VMs from your terminal.

Requires Bun 1.2.19 or later on your `PATH`.

```sh
bun add -g kyora
```

Run this from a directory you want to upload. Approve the login code in your browser.

```sh
kyora login
kyora vms run -- pwd
```

The CLI uploads the current directory to a fresh VM. After `pwd` prints `/work`, the CLI destroys the VM.

## Choose the guest OS

On enabled accounts, `kyora vms create` and `kyora vms run` take `--os macos` or `--os windows`. Linux is the default. Both guests use open networking and support commands and file transfers.

- macOS uses `macos-15` on arm64 with 6 vCPUs and 16 GB of memory, or 12 vCPUs and 32 GB. A full fleet refuses the create immediately.
- Windows uses `windows-ci` or `--image windows-desktop` with 4 vCPUs and 12 or 16 GB, or 8 vCPUs and 32 GB. Use paths under `/work` and omit `--git`.

## Work in a named VM

| Command | Action |
| --- | --- |
| `kyora vms new dev` | Start `dev` and enter its shell. Press Enter, then `~.` to detach. |
| `kyora vms ls` | List your VMs. |
| `kyora vms push dev` | Upload the current directory to `/work`. |
| `kyora vms exec dev -- find .` | List the files and directories under `/work`. |
| `kyora vms attach dev` | Reconnect to the same shell. |
| `kyora vms rm dev` | Destroy the VM. |

## Build an image

```sh
kyora image build ci-web --from gha-runner --file setup.sh --allow downloads.example.com
```

Repeat `--allow` for up to 32 hostnames or wildcard suffixes such as `'*.example.com'`. These hosts are available to the build alongside the package registries. Changing the list keeps the same image cache key.

`kyora --help` · `kyora vms --help` · [Docs](https://docs.kyora.sh) · [kyora.sh](https://kyora.sh)

Apache-2.0. The package includes `LICENSE` and `NOTICE`.
