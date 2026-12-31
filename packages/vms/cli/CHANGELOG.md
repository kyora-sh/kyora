# kyora

## 0.10.1

### Patch Changes

- 52c9221: The CLI's downloads and the Python wheels bring a file `LICENSE-THIRD-PARTY` with the licenses of the software in their binaries. The `NOTICE` of the Python package no longer names software that isn't in it.

## 0.10.0

### Minor Changes

- 38f13bc: The command is now `kyora vm`. The old spelling `kyora vms` still works, prints a deprecation notice on stderr and will be removed in a later version.

### Patch Changes

- 693ae11: On Windows, `install.ps1` and a `kyora update` that fails no longer leave a temporary file behind when a virus scanner still holds it for a moment: they try for up to 5 seconds to remove it.
- d2a5fab: Ctrl-C while `kyora vm new` opens its session says how to come back to the sandbox and how to end it. On Windows, Ctrl-C right after `kyora vm new` or `kyora vm create --json --open` got its sandbox no longer ends the command before it has said which sandbox that is.
- 8ff1032: The size of a download in `kyora vm pull --json` and `kyora vm run --json` could be a little too small: the padding after the end of the archive was not counted when it arrived late. The files were complete.
- 1804e32: Ctrl-C during `kyora vm storage put` stops the upload and leaves nothing of it behind. A queued create whose answer is lost on the way asks for it again, and is cancelled if that fails, so that no sandbox runs on without your knowing of it. On Windows, Ctrl-C at the very end of `kyora vm create` no longer ends the command before it has printed the id of the sandbox.
- c068e4a: On Windows, `install.ps1` and `kyora update` no longer fail when a virus scanner holds the old or the new program for a moment: they try for up to 5 seconds to put the new one in place.
- b8c347f: `kyora` now has a build for Windows on ARM: `npm install -g kyora` and `irm https://kyora.sh/install.ps1 | iex` install it there. On a system without a build, npm's `kyora` says so instead of asking for a newer Node.js.

## 0.9.0

### Minor Changes

- 792d824: `kyora` is now one native program: it starts faster and no longer needs Node.js, Bun or Deno. Commands, flags, output, exit codes, saved logins and settings stay the same.
  
  - Install it without npm: `curl -fsSL https://kyora.sh/install.sh | sh`, or `irm https://kyora.sh/install.ps1 | iex` in PowerShell on Windows.
  - `npm install -g kyora` installs the same program for macOS, Linux and Windows (x64). On Windows, npm's `kyora` works in Git Bash only, and not at all when Bun installed it: use the script for PowerShell and cmd.
  - `kyora update` installs the newest version. For a kyora that belongs to a project, that pnpm 11 or newer installed, or that npx and the like fetched, it says what to run or update instead.
  - `import … from "kyora"` is gone: use [`@kyora-sh/sdk`](https://www.npmjs.com/package/@kyora-sh/sdk).

## 0.8.0

### Minor Changes

- b8d69f7: `kyora run` and `kyora tui` are removed. The agent harness behind them is retired and no longer part of this repository.

### Patch Changes

- c3db0f3: Under Node.js 22.15 and 23.11, a request that gets no answer, or only part of one, times out, as it already did under Bun, Deno and the other supported Node.js versions. Before, commands such as `kyora vms ls` could wait for ever.
- 6223c80: Under Node.js, an upload whose reply the connection cut off is sent again, as it already was under Bun.
- 1524cda: A pull keeps the local file until the new one has arrived, so a download that breaks off for good no longer loses it.
- 280f9e7: A pull is stricter about the link targets, the file names on Windows and the headers of the archive it unpacks.
- ee88cb1: What `kyora vms push` and `kyora vms run` send from a repository:
  
  - Untracked files in a nested repository or a submodule stay here when the repository around it ignores them.
  - Files behind a symlink that took a tracked directory's place stay here, as `git status` has them deleted.
  - `--git` sends the history only when the git directory is the directory's own: its `.git`, or one that names it, as those of linked worktrees and submodules do.
  - Objects a partial clone lacks are not fetched on the way: `--git` says how to get them.
- 9cc3787: When the network goes away without a word while `kyora vms exec` or `kyora vms run` follows a command, the reattach and the requests after it no longer wait up to 30 seconds for another connection that went away with it.
- a2a00b5: Under Node.js 22, `kyora vms shell` acts on a refused terminal attach at once instead of after 30 seconds, and under Deno an upload whose reply was cut off is sent again.
- d8804b2: When `kyora back --pr` or `kyora session pull --pr` can't push the branch, the next pull goes on from what came back, instead of making a second copy of the conversation.
- 49a4957: Under Bun, `kyora vms shell`, `attach` and `new` come back up to 30 seconds sooner when the network went away without a word: a reattach no longer waits for another connection that went away with it.
- 29bb0f0: `kyora switch`: usage is attributed to slots again after a crash cut off a line of the switch history, and token URL overrides follow the same rules as the usage ones.

## 0.7.1

### Patch Changes

- 9d1c06a: Signing in no longer deletes a login saved for the other kyora cloud host: with logins for both `api.kyora.sh` and `cloud.kyora.sh`, each command uses its own host's, and with one it is used for both. Logins to other servers keep their org tokens as before, and a logout during `kyora vms org use` is no longer undone.

## 0.7.0

### Minor Changes

- b7e4299: The CLI and SDKs now default to `https://api.kyora.sh`, and existing CLI logins carry over. Set `KYORA_VMS_URL` to override the default API host.

### Patch Changes

- 61d6982: `kyora vms create --os windows --image windows-desktop` gets the Windows GPU desktop without `--stealth`, and `--display` on Windows needs only `--image windows-desktop`. `--stealth` is the Linux GPU desktop; `--os windows --stealth` still selects the Windows one.

## 0.6.4

### Patch Changes

- d23beb3: The help and README describe Linux on arm64 (`kyora vms create --arch arm64`) as limited by capacity, no longer by account.
- 1f83c56: `kyora vms create --display` also takes `720p`, `1080p` and `1440p`, and sets the screen size of a Windows desktop: `kyora vms create --os windows --stealth --display 1440p`.

## 0.6.3

### Patch Changes

- bda2e90: `kyora vms tokens create --image NAME` limits a token to the account images it names, by name or `name-*` prefix. The help text and shell completion list the `images:build` capability.

## 0.6.2

### Patch Changes

- d3c9748: `kyora vms image build` works again on the current base images. A spec with `files` failed in the builder with a mount error.
- 76b3b41: `kyora vms ls` and `kyora vms shell <id> --list` no longer wake a sleeping VM: unknown terminals show as `-`. `kyora vms attach` waits for a VM in cold storage.
- 2cd8ebb: `kyora vms run`, `exec`, `push` and `pull` now wait up to 35 minutes for a local network or DNS outage to clear. If `run` loses the command's result, it keeps the VM and prints how to fetch any requested outputs.

## 0.6.1

### Patch Changes

- 370909e: `kyora vms run` and `kyora vms exec` now reconnect when the server identifies a command and detaches before confirming it started.
- 97069a3: `kyora vms run` and `kyora vms exec` now try to reconnect if the connection breaks after the server identifies the command but before the first line arrives.
- 54a946b: When it runs on Bun, `kyora vms run` now keeps running under `nohup` after you close the terminal.
- 212f875: When `kyora vms run` or `kyora vms exec` runs out of time to reconnect, it reports the last known reason for the connection failure.

## 0.6.0

### Minor Changes

- 88f9897: The `kyora` CLI runs under Node.js (22.15 or later) and Deno as well as Bun: `npx kyora`, `npm i -g kyora`, `bunx kyora` and `deno run -A npm:kyora` all work, from the same package. The installed command uses Bun 1.3.3 or later when it is on your PATH and Node.js otherwise; under either, nothing is read from the working directory's `.env` or `bunfig.toml`. (Bun before 1.3.3 reads a `.env` despite `--no-env-file`; with no Node.js beside it, it still runs, and kyora refuses a `KYORA_*` value such a file planted, as before.)
- c83ffa8: Add `kyora vms desktop <sandbox> [--no-open] [--stop]` to open or end a sandbox's browser desktop link, and `kyora vms share <sandbox> screen --control [--ttl 2h] [--json]` to print a full-control desktop link that works until its end (`--ttl`, 2 hours by default, 24 hours at most), listed and revocable, for accounts that have it, and the 60-second sign-in link for the others. `kyora vms create` also gains `--open` to open a new sandbox's desktop, `--arch arm64` for arm64 Linux sandboxes on kyora cloud, and `--stealth` for Linux or Windows sandboxes with a dedicated GPU passed through on kyora cloud (they boot that system's desktop image, `windows-desktop` on Windows, with or without `--open`, and wait long enough for its first start).
- c043ddf: `kyora mcp` serves the CLI as an MCP server on stdio (`claude mcp add kyora -- kyora mcp`). `kyora publish <dir|file>` publishes a static page at its own URL, private unless `--public`, and `kyora pages ls|show|rm|login` manages them.
- 04b5f4a: macOS and Windows sandboxes: `--os macos|windows` on `kyora vms create` and `kyora vms run`, and `os` on the SDKs' create request and sandbox, for accounts they are enabled for. The error catalogs gain `macos_not_enabled`, `macos_unsupported`, `windows_not_enabled` and `windows_unsupported`. `kyora vms exec` and `run` also end cleanly when the sandbox no longer exists and say why it ended, and `run` names the missing and the fetched paths when an `--out` is missing.
- 77aef91: `kyora switch agy save`, `load` and `clear` work with unified Antigravity logins on macOS, so you can switch between accounts without signing in again. `load` checks with agy that the saved account is active, and puts the previous login back when it is not. kyora-switch never renews a unified login: agy does, once it is loaded.

### Patch Changes

- 7a8c0c6: A refusal the API marks `retryable: false` under a code that is usually transient (for example a `503 no_capacity` for a lifetime no machine allows) is now treated as final. The CLI prints the server's own advice without appending its generic capacity hint ("ask for less or retry later"). Both SDKs class it as `limit` instead of `transient` (Python: a `LimitError`), with `retryable` false, so code that retries transient errors leaves it alone.
- 77445d4: `kyora vms images build <name> --from <base>` takes a repeatable `--allow HOST`, the build's `build.allow`: hosts the build sandbox reaches beyond the package registries.
- 5b5a085: `kyora switch agy` recognizes unified Antigravity logins on macOS. Save a reference to the current account, check the active slot and see its remaining quota. To change accounts, sign in through agy and use `load` to verify the slot.

## 0.5.0

### Minor Changes

- 1cde4c6: `kyora switch tokens --since <time> [--until <time>]` counts tokens over an exact window, by each reply's own timestamp, so a session that began earlier counts only its replies inside the window. `--json` prints totals plus `by_model`, `by_hour` and `by_session` (main sessions and subagents, never counted twice) with input, output, cache-read and cache-write tokens apart. `--prices openrouter` adds list prices and a cost from OpenRouter's public model list, and `--project <dir>` scopes the count to sessions run in one directory.

## 0.4.1

### Patch Changes

- 852e55b: A failed command names the command it was and prints the server's reference when one is available. `kyora vms run` waits and asks again when the platform refuses to start a command for now, and keeps the sandbox if the command never starts. A rate-limited request shows the server's own message, without the unrelated hint about concurrent sandboxes.
- 4d068f2: `kyora vms exec` and `kyora vms run` reattach to a command across a break of up to 10 minutes and say when they reattached. `vms run` retries downloads through a lost connection and keeps a sandbox whose outputs did not come down, printing the `kyora vms pull` command that fetches them; a sandbox that ended says so and why, and an internal error prints a reference.

## 0.4.0

### Minor Changes

- 197178f: Private networks on kyora cloud. The CLI gains `kyora vms networks create <name> --cidr <cidr>`, `ls`, `show <id|name>` and `rm <id|name>`, and `--private-network ID[:IP]` (repeatable) on `create`, `run` and `new` joins a sandbox to one or more networks, optionally at a fixed IPv4 address. Both SDKs gain `networks.list`, `create`, `get` and `delete`, and their create requests take `privateNetwork` / `privateNetworks` (Python: `private_network` / `private_networks`); a sandbox reports the networks it is a member of. Private networks are enabled per account: until then these calls fail with `privnet_not_enabled`, whose message says how to get them, and the CLI prints it as it comes.

## 0.3.0

### Minor Changes

- b5a3011: `kyora vms snapshot <sandbox>`, `kyora vms snapshot ls | show | rm` and `kyora vms restore <snap>` take, list, delete and restore snapshots; `kyora vms ls --label key=value` filters by label. `VmsClient` gains `snapshot`, `snapshots`, `getSnapshot`, `deleteSnapshot`, `restore`, `expose`, `ports`, `unexpose`, `releaseName`, and `list({ labels, limit, cursor })`, which follows `next_cursor`.

## 0.2.0

### Minor Changes

- eb60fb8: `kyora vms images check [dir]` reports what CI makes of `.github/kyora.yml` (each warning, exit 1 when it refuses an image), and `kyora vms images build <name> --from gha-runner` builds from a setup script or packages.

### Patch Changes

- 08fbe7d: Capacity notes speak of room in a region (`no room in us`), and `kyora vms nodes` is described as the admin view it is.
- 8ed782e: `kyora vms` takes the sandbox ids kyora cloud mints with the region only (`sb_eu_…`) as full ids.

## 0.1.1

### Patch Changes

- 9b777a7: Messages from `kyora` start with `[kyora]`; the `kyora-vms` alias keeps `[kyora-vms]`.
