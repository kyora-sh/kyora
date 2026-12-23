# kyora

Run commands in disposable VMs from your terminal.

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

To call kyora cloud from TypeScript, use [@kyora-sh/sdk](https://www.npmjs.com/package/@kyora-sh/sdk).

Run this from a directory you want to upload. Approve the login code in your browser.

```sh
kyora login
kyora vms run -- pwd
```

The CLI uploads the current directory to a fresh VM. After `pwd` prints `/work`, the CLI destroys the VM.

The CLI connects to `https://api.kyora.sh` by default. Existing kyora cloud logins carry over. Set `KYORA_VMS_URL` to choose another server. A `kvms_` key alone still selects `https://vms.kyora.sh`.

After the server has answered, `kyora vms run` waits up to 35 minutes for a local network or DNS outage to clear. If it loses the command's result, it exits 125. If the VM still exists, it keeps it and prints the `kyora vms pull` command for any requested outputs.

Closing the terminal stops `kyora vms run` and destroys the VM, unless you start it with `nohup`. On Linux, `setsid -f kyora vms run --out result -- ./build.sh </dev/null >run.log 2>&1` starts a detached run.

## Choose the guest OS

`kyora vms create` and `kyora vms run` take `--os macos` or `--os windows`. Linux is the default. Capacity for both is limited. Both guests use open networking and support commands and file transfers.

- macOS uses `macos-15` on arm64 with 6 vCPUs and 16 GB of memory, or 12 vCPUs and 32 GB. A full fleet refuses the create immediately.
- Windows uses `windows-ci` or `--image windows-desktop` with 4 vCPUs and 12 or 16 GB, or 8 vCPUs and 32 GB. Use paths under `/work` and omit `--git`.

`kyora vms create --arch arm64` starts a Linux desktop on Apple silicon with open networking. Capacity is limited, so a create may find no room. It is billed at the macOS rate per vCPU and GB of memory, disk included.

`kyora vms create --stealth` requests a Linux desktop with a dedicated GPU and open networking. Capacity is limited. `kyora vms create --os windows --image windows-desktop` requests the Windows desktop, on the same GPU machines, without `--stealth` (64 GB disk); `--os windows --stealth` still selects it. Add `--open` to open the desktop in your browser.

Choose the Windows screen size at creation with `kyora vms create --os windows --image windows-desktop --display 1440p`. Choose `720p`, `1080p` or `1440p`. Other sizes may be refused. The default is 1920x1080.

With `--stealth`, `--image desktop` selects the default GPU desktop for that OS. Other explicit image names take precedence. The CLI ignores `KYORA_VMS_IMAGE` and account image locks for stealth guests.

## Work in a named VM

| Command | Action |
| --- | --- |
| `kyora vms new dev` | Start `dev` and enter its shell. Press Enter, then `~.` to detach. |
| `kyora vms ls` | List your VMs. |
| `kyora vms push dev` | Upload the current directory to `/work`. |
| `kyora vms exec dev -- find .` | List the files and directories under `/work`. |
| `kyora vms attach dev` | Reconnect to the same shell. |
| `kyora vms rm dev` | Destroy the VM. |

## Publish a page

```sh
kyora publish ./report
kyora publish ./dist --name my-app --public --spa
kyora pages ls
kyora pages show my-app
kyora vms domain add www.example.com --page my-app
```

A publish uploads a directory or a single file to a new prefix in the `pages` bucket. Use `--bucket` to choose another bucket. Review your files first. The CLI skips symlinks, Git metadata, environment files and common local credential files. The limit is 2,000 files and 500 MB.

Publishing with the same name replaces the page. Each publish is private unless you pass `--public`. `kyora pages login NAME` prints a private login link valid for 60 seconds. `kyora pages rm NAME` releases the name and removes unused files from a previous CLI publish. Use `--keep-files` to retain them.

## Connect an MCP client

Run `kyora mcp` in the project directory as a stdio server. It uses your CLI login or `KYORA_TOKEN`. To register it with Claude Code, run `claude mcp add kyora -- kyora mcp`.

The tools can upload project files, run commands in VMs, write downloads and manage pages, storage, domains and deploys. Local paths must stay inside the server directory. Review tool requests before approving them. `vms_run` removes the VM after the command unless you request `keep`.

## Build an image

```sh
kyora image build ci-web --from gha-runner --file setup.sh --allow downloads.example.com
```

Repeat `--allow` for up to 32 hostnames or wildcard suffixes such as `'*.example.com'`. These hosts are available to the build alongside the package registries. Changing the list keeps the same image cache key.

`kyora --help` · `kyora vms --help` · [Docs](https://docs.kyora.sh) · [kyora.sh](https://kyora.sh)

Apache-2.0. The package includes `LICENSE` and `NOTICE`.
