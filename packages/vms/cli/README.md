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

## Work in a named VM

| Command | Action |
| --- | --- |
| `kyora vms new dev` | Start `dev` and enter its shell. Press Enter, then `~.` to detach. |
| `kyora vms ls` | List your VMs. |
| `kyora vms push dev` | Upload the current directory to `/work`. |
| `kyora vms exec dev -- find .` | List the files and directories under `/work`. |
| `kyora vms attach dev` | Reconnect to the same shell. |
| `kyora vms rm dev` | Destroy the VM. |

`kyora --help` · `kyora vms --help` · [Docs](https://docs.kyora.sh) · [kyora.sh](https://kyora.sh)

Apache-2.0. The package includes `LICENSE` and `NOTICE`.
