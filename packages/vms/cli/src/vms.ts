import { isQuality, type DesktopQuality } from "../../shared/desktop-quality"
import { userEgressAllow } from "@kyora-sh/hostnames"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { NETWORKS, VERSION, VmsClient, WINDOWS_DESKTOP, type CreateSpec, type ExecRequest, type Network } from "./api"
import { completion, completionNames } from "./completion"
import { confirmAll, ergonomicCommand, SIZES } from "./ergonomics"
import { resolveDestructiveTarget, resolveTarget, sandboxArgs, validName } from "./names"
import { computer, computerAction, ComputerUsage, parseDisplay, parseScale, screenshot } from "./computer"
import { imageCommand, isImageId } from "./account-images"
import { isPinnedRef, lockedImage } from "./image-refs"
import { checkUrl, DEFAULT_URL, loadConfig } from "./config"
import { gitMax, type HistoryOptions } from "./history"
import { controlLink, showSignIn } from "./desktop"
import { login, logout, whoami } from "./login"
import { orgList, orgUse } from "./orgs"
import { FAILED, json, note, printJson, write } from "./output"
import { regions } from "./regions"
import { usageCommand } from "./usage"
import { topCommand } from "./top"
import { run } from "./run"
import { stdinText } from "./runtime"
import { sessionMain, SessionUsage } from "./sessions/cli"
import { storageMain, StorageUsage } from "./storage"
import { tokensMain, TokenUsage } from "./tokens"
import { create, exec, health, list, nodes, pullPaths, pushDir, remove } from "./session"
import { domainCommand } from "./domains"
import { networksCommand, parsePrivateNetworks, resolvePrivateNetworks } from "./networks"
import { snapshotCommand } from "./snapshots"
import { killSession, listSessions, shell } from "./shell"
import { MAX_SHARDS } from "./shard"
import { remotePath, WORK } from "./transfer"
import { diskGb, memoryMb, parseSeconds, positiveInt } from "./units"

export const HELP = `kyora vms: run commands in disposable VMs

happy path:
  kyora vms new [name] [-- cmd…]            start a fresh VM and enter its shell
  kyora vms ls [name|id-prefix]             your sandboxes, by name
  kyora vms usage [--json]                 monthly spend estimate and spend limit
  kyora vms top [--once|--json]             live usage of your running VMs (--interval 2, --region ID)
  kyora vms attach [name|id-prefix]         back into its main shell (also ssh)
  kyora vms rm <name|id-prefix>… | --all    destroy sandboxes (--all confirms; --yes for scripts)
  kyora vms run [options] -- <cmd…>        upload this directory, run <cmd> in a fresh
                                            sandbox, stream its output, fetch --out, destroy

more commands (every sandbox argument accepts a name, id or unique id prefix):
  kyora vms rename <x> <name>               change a sandbox name
  kyora vms ttl <x> <duration|none>         set total lifetime from creation
  kyora vms completion bash|zsh|fish        shell completions with sandbox names
  kyora vms create [name] [options]         start a sandbox, print its id; --open also opens its desktop in
                                            your browser, as kyora vms desktop does (--image desktop)
  kyora vms network <id> --allow HOST... [--no-registries | --none]
                                            replace allowed hosts, optionally drop registries
                                            --no-registries keeps omitted hosts; --none clears them
                                            unless --allow supplies a replacement
  kyora vms exec <id> [options] -- <cmd…>   run a command in a sandbox
  kyora vms push <id> [dir] [--dest /work]  upload a directory (git-aware, like run; --no-git,
                                            --git, --git-depth, --git-base, --shards too)
  kyora vms pull <id> <path>… [--to dir]    download sandbox paths and unpack them here
  kyora vms screenshot <id> [-o file.png]   a screenshot of a desktop sandbox's screen (--image desktop)
  kyora vms computer <id> <action> [args…]  drive its desktop: left_click 640 400, type "hello", key ctrl+l,
                                            scroll down 5, … (actions under "desktop" below)
  kyora vms shell <id> [-- cmd…]            a terminal in the sandbox: a tmux session that keeps running
                                            when you detach or the network drops (options under "shell")
  kyora vms share <x> screen|tty:SESSION   show a live run to your team, view only (--ttl 2h); another X display
                                            with --socket PATH [--xauthority PATH], a constrained viewer --quality low;
                                            --mode broadcast for larger audiences, --mode vnc (default);
                                            a broadcast's --keys full shows viewers the characters typed (masked by default);
                                            --record BUCKET[/PREFIX] keeps it as fMP4 and HLS in your bucket (a broadcast),
                                            in segments of --segment-seconds N (2-10, default 10)
  kyora vms share <x> --list|--revoke ID   list active shares or revoke one and close its viewers
  kyora vms share <x> screen --control      print a link to the desktop with full control (--ttl 2h, at most 24h);
                                            --list shows it, --revoke ID ends it, desktop <x> --stop ends all;
                                            an account without durable links gets one that must be opened
                                            within 60 s, and --ttl does not apply to it
  kyora vms desktop <x> [--no-open]         open a desktop sandbox's screen in your browser, full control, behind
                                            your kyora login; prints its URL (run it again to sign in again);
                                            --no-open and --json print the 60 s sign-in link instead of opening it
  kyora vms desktop quality <x> [--set low|mid|high|custom:FPS:MBPS] [--json]
  kyora vms desktop <x> --stop              end the desktop link and close its viewers
  kyora vms expose <id> <port> [--name label] [--public] [--trusted]   print a private URL through kyora cloud
  kyora vms expose [<id>] --list            list exposed ports, or all held names
  kyora vms unexpose [<id>] <label>         release a name (30-day cooldown for other accounts)
  kyora vms snapshot <x> [--full] [--name N] [--ttl 7d] [--no-wait]
                                            save a sandbox's files (--full: memory too, if allowed); prints snap_…
  kyora vms snapshot ls | show <snap> | rm <snap>…
                                            your snapshots (also kyora vms snapshots)
  kyora vms restore <snap> [create options] [--no-resume]
                                            a new sandbox from a snapshot; waits until it runs
  kyora vms ls --label key=value            only sandboxes with that label (repeatable)
  kyora vms domain add <hostname> --to <label> [--dcv http|txt]
                                            serve a public name on your own domain: prints the DNS
                                            records to add (a CNAME to custom.kyora.run); --page <name>
                                            instead of --to serves one of your public pages
  kyora vms domain ls | status <hostname> | rm <hostname>
                                            your custom domains and their current status
  kyora vms networks create <name> --cidr <cidr>
                                            a private IPv4 subnet your sandboxes can join (--private-network)
  kyora vms networks ls | show <id|name> | rm <id|name>
                                            your private networks and their members (--json)
  kyora vms resize <id> --disk <size>       grow a running sandbox disk, for example --disk 60G
  kyora vms health                          is the host up, is the key accepted
  kyora vms regions [default <id>|global]   kyora cloud's regions, what is free in each, and
                                            where your creates go; make one your default
  kyora vms images [--json]                 fleet image availability
  kyora vms images build <profile> --node <name> | --all   admin: rebuild now
  kyora vms image build [kyora.image.json]  build your image from a spec in a throwaway sandbox and store it
                                            as name@N (the same spec, files and base: reused at once); --json,
                                            --name N, --region R; create --image name[@N] boots it
  kyora vms images build <name> --from gha-runner [--file setup.sh] [--package P]... [--allow HOST]...
                                            the same from a setup script or packages on a kyora image: a CI
                                            class image or --image; --allow is build.allow; images is image
                                            for every subcommand
  kyora vms image check [dir]               what CI makes of dir/.github/kyora.yml: each warning, exit 1 when
                                            it refuses some (a Dockerfile, a file it can't read); --json
  kyora vms image lock [kyora.image.json]   pin the newest version in kyora.image.lock: create --image name
                                            here boots the pinned one
  kyora vms image ls | versions <name> | rm <name@N|img_…> | usage
                                            your images by name, one name's versions, delete one, storage
  kyora vms image push <file.ext4> --name N [--region R]   store an ext4 you built yourself as name's next version
  kyora vms nodes                           kyora cloud's machines (admins only)
  kyora vms session …                       move a Claude Code session to a VM and back
                                            (also \`kyora session …\`; \`kyora vms session --help\`)
  kyora vms storage …                       private object storage: buckets, put, get, ls, rm,
                                            presign (\`kyora vms storage --help\`)

account (kyora cloud):
  kyora vms login [--url URL]               sign in through the browser; the token is kept
                                            in ~/.config/kyora/credentials.json (0600)
  kyora vms login --org ORG                 a token that acts as an org you're in (its sandboxes,
                                            caps and tokens are shared by its members)
  kyora vms org ls                          your orgs, and which account commands act as
  kyora vms org use <org>|personal          act as that org from now on (or as yourself again)
  kyora vms logout [--url URL]              forget the tokens for that server here
  kyora vms whoami                          whose token is in use
  kyora vms tokens create|ls|revoke         scoped API tokens (tokens --help for options)

sandbox (run, create, new):
  --no-share        never allow view share links, for this sandbox or restores of its snapshots
  --name NAME       sandbox name: 1-32 characters of a-z, 0-9 and - (else a friendly name)
  --size s|m|l|xl  CPU/RAM: 2/4G, 4/8G, 8/16G, 16/32G; --cpus/--memory override either
                    new defaults: network registries, server TTL, idle 1h
  --network MODE    none (default): no network at all
                    registries: package registries only (crates.io, npm, PyPI, GitHub…)
                    open: the internet, if your key allows it
  --allow HOST      repeatable, up to 32 exact hostnames or *.suffix (IDNA supported)
                    none + allow: allowlist only; registries + allow: both; open refuses allow
                    public URL labels must be exact for non-admins
                    TLS SNI filtering cannot prevent HTTP Host fronting between names sharing
                    a wildcard certificate, e.g. *.kyora.run, through any allowed name
  --private-network ID[:IP]  join a private network by id or name, optionally at a fixed IPv4 address; repeat for several
  --cpus N          vCPUs (default 4)
  --allocated-cpus N Fractional CPU allocation (default --cpus)
  --cpu-limit N     CPU cap fraction (0.05-1, default 1)
  --max-memory SIZE Memory ceiling (default --memory)
  --autoscale       Grow and shrink memory within the ceiling
  --memory SIZE     RAM, e.g. 16G (default 8G)
  --disk SIZE       scratch disk behind /work, e.g. 60G (default 30G)
  --ttl DURATION    lifetime, e.g. 2h or none (default 8h)
  --idle DURATION   idle timeout or none (default 20m; none with --ttl none)
  --image NAME      the guest image, e.g. desktop (default: $KYORA_VMS_IMAGE, else the machine's
                    default image); desktop for a screen to drive (computer use); one of your
                    account's images as name (its newest; the version kyora.image.lock pins, if
                    this directory has one), name@N, name@sha256:… or img_… (kyora vms image ls)
  --arch arm64      create only, Linux on Apple silicon (limited capacity). Boots desktop
                    on network open. Use --open --json for desktopLink.loginUrl.
  --os linux|macos|windows  macos (create and run) boots macOS on arm64 (image macos-15)
                    on network open, 6 vCPUs/16G (or --cpus 12 --memory 32G), disk 100G;
                    exec, files and desktop links (no terminal, snapshots or hibernation). It
                    never waits for capacity (--wait is not used), a full fleet fails at once.
                    windows (create and run) boots Windows Server (windows-ci by default,
                    or --image windows-desktop) on network open, 4 vCPUs/12G (also
                    4/16G or 8/32G), disk 150G. Exec and files under /work, which
                    is D:\\work (no --git, terminal, snapshots or hibernation).
                    Capacity for both is limited. A direct server boots its own image.
  --stealth         create only, a Linux cloud desktop with a dedicated GPU and open network
                    (limited capacity). Defaults to the Linux GPU desktop; --image desktop
                    selects the same. Ignores KYORA_VMS_IMAGE and kyora.image.lock.
                    Not needed for Windows: --os windows --image windows-desktop gets the
                    GPU desktop (64G disk); --os windows --stealth still selects it.
  --desktop-quality low|mid|high|custom:FPS:MBPS   initial stream limits on supported Linux desktops
  --display SIZE    a desktop image's screen size: WIDTHxHEIGHT, 720p, 1080p or 1440p (default
                    1280x800, at most 2560x1440). On Windows, use --image windows-desktop
                    at create only (default 1920x1080). Sizes other than 720p, 1080p and 1440p
                    may be refused there.
  --region ID       kyora cloud: run in this region and only there (eu, us, apac; default:
                    $KYORA_VMS_REGION, else your default). global, or none: a region is
                    chosen automatically, nearest first (a fallback is said on stderr)
  --wait DURATION   kyora cloud: when capacity is unavailable, wait for up to this long
                    (default 15m, the most it allows), printing your place on stderr;
                    Ctrl-C cancels the create
  --no-wait         fail at once when capacity is unavailable (exit 125)

command (run, exec):
  --timeout DURATION  kill the command after this long, e.g. 45m (exit 124); a minute past
                      that, kyora stops waiting for it whatever its stream does (124 too)
  -e, --env K=V       set a variable for the command; --env K passes your own $K
  --cwd DIR           working directory, relative to /work (default /work)
  --stdin             send this process's stdin to the command

run:
  --dir DIR         what to upload (default .): in a git repo the tracked files plus
                    untracked ones .gitignore does not exclude, else everything but
                    .git, node_modules, target, .venv and dist
  --no-git          walk --dir as if it were not a repo (gitignored files go up too)
  --git             also send the history (a git bundle) and set up /work/.git: HEAD, its
                    branch, origin (no credentials), and your index, so git status and
                    git diff show what they show here. Your .git itself never goes up. All
                    of HEAD's history unless bounded, at most 1 GiB (KYORA_VMS_GIT_MAX)
  --git-depth N     only the last N commits of HEAD (implies --git)
  --git-base REF    REF too (e.g. origin/main) and the commits from it and HEAD back to
                    their merge base, for \`git diff REF\`, \`git log REF..\` (implies --git)
  --shards N        split the upload into N archives that go up and unpack side by side
                    (1-${MAX_SHARDS}; cloud default: one per 256 MiB, up to 8; direct server default: 1)
  -o, --out PATH    download PATH (relative to /work) afterwards, whatever the exit code
  --to DIR          where --out lands (default --dir), laid out as under /work
  --keep            keep the sandbox and print its id instead of destroying it. Without it,
                    an --out that failed to download (not a missing path) or a lost stream
                    keeps it 1h (KYORA_VMS_KEEP_ON_FAILURE_TTL, seconds) for kyora vms pull,
                    and a command its exec limit refused on every try (it never ran) keeps it
                    as long, or until its idle timeout, for kyora vms exec or kyora vms rm

shell (a persistent terminal):
  --name NAME       the session (default main); another name is another session
  -- cmd…           run cmd in a new window of the session (claude, htop, vim…), once
  --view            watch it: your keys go nowhere
  --list            the sandbox's sessions, attached or not, and what runs in them
  --kill NAME       end a session and everything in it
  -e, --env K=V     and --cwd DIR: for the window cmd runs in
  --clipboard       let the sandbox set your terminal's clipboard (OSC 52; also KYORA_VMS_CLIPBOARD=1).
                    Off, those sequences are taken out of what reaches your terminal
                    ~. after Enter detaches (the session keeps running; tmux's C-b d does too); a
                    dropped connection reattaches by itself, and the screen is redrawn. A session
                    something runs in keeps the sandbox from idling out, within its --ttl

desktop (screenshot, computer; the Anthropic computer-use tool's actions):
  actions           screenshot · zoom x0 y0 x1 y1 · left_click|right_click|middle_click|double_click|
                    triple_click [x y] · left_click_drag x0 y0 x1 y1 · mouse_move x y ·
                    left_mouse_down|left_mouse_up [x y] · cursor_position · scroll up|down|left|right
                    amount [x y] · type text… · key combo… (ctrl+s, Return, alt+Tab) ·
                    hold_key combo seconds · wait seconds · info; text that starts with - goes after --
  --region x,y,w,h  screenshot: only that part of the screen, at full resolution (a zoom; for
                    run and create, --region is the region to run in)
  --scale F         the screenshot's size times F (0.1-1); coordinates stay the screen's
  --screenshot      computer: a screenshot after the action (once the screen settled, 1 s)
  --modifiers KEYS  computer: keys held for a click, drag or scroll, e.g. shift or ctrl+alt
  --repeat N        computer key: press it N times
  -o, --out FILE    where a screenshot goes (default ./<id>-<time>.png; - for stdout)

  --json            machine-readable output (run and exec: NDJSON events)
  -h, --help        this help
  -v, --version     print the version

exit codes: the remote command's own; 124 when --timeout hit; 128+n when it died
of signal n (130 after Ctrl-C); 125 when kyora itself failed; 123 when the requested image is unavailable.
A command that succeeded but left an --out path missing is 125 too, and the message says so.

config: KYORA_VMS_URL, and KYORA_VMS_KEY (a server's kvms_… key) or KYORA_TOKEN (a
kyora cloud kyora_… token), from the environment, else KEY=VALUE lines in
~/.config/kyora-vms/env, else the \`kyora vms login\` for that URL. With nothing set it
is kyora cloud, ${DEFAULT_URL} (a kvms_ key alone still means https://vms.kyora.sh).`

const OPTIONS = {
  dir: { type: "string" },
  network: { type: "string" },
  allow: { type: "string", multiple: true },
  "no-share": { type: "boolean" },
  socket: { type: "string" },
  xauthority: { type: "string" },
  quality: { type: "string" },
  mode: { type: "string" },
  keys: { type: "string" },
  record: { type: "string" },
  "segment-seconds": { type: "string" },
  "no-registries": { type: "boolean" },
  none: { type: "boolean" },
  image: { type: "string" },
  os: { type: "string" },
  arch: { type: "string" },
  stealth: { type: "boolean" },
  cpus: { type: "string" },
  "allocated-cpus": { type: "string" },
  "cpu-limit": { type: "string" },
  "max-memory": { type: "string" },
  autoscale: { type: "boolean" },
  size: { type: "string" },
  memory: { type: "string" },
  disk: { type: "string" },
  ttl: { type: "string" },
  idle: { type: "string" },
  wait: { type: "string" },
  "no-wait": { type: "boolean" },
  // deprecated: naming a region is strict already
  strict: { type: "boolean" },
  timeout: { type: "string" },
  env: { type: "string", short: "e", multiple: true },
  cwd: { type: "string" },
  stdin: { type: "boolean" },
  out: { type: "string", short: "o", multiple: true },
  to: { type: "string" },
  dcv: { type: "string" },
  page: { type: "string" },
  cidr: { type: "string" },
  "private-network": { type: "string", multiple: true },
  keep: { type: "boolean" },
  dest: { type: "string" },
  "no-git": { type: "boolean" },
  git: { type: "boolean" },
  "git-depth": { type: "string" },
  "git-base": { type: "string" },
  shards: { type: "string" },
  node: { type: "string" },
  all: { type: "boolean" },
  yes: { type: "boolean" },
  url: { type: "string" },
  org: { type: "string" },
  "desktop-quality": { type: "string" },
  set: { type: "string" },
  display: { type: "string" },
  region: { type: "string" },
  scale: { type: "string" },
  screenshot: { type: "boolean" },
  modifiers: { type: "string" },
  repeat: { type: "string" },
  name: { type: "string" },
  from: { type: "string" },
  file: { type: "string" },
  package: { type: "string", multiple: true },
  private: { type: "boolean" },
  public: { type: "boolean" },
  trusted: { type: "boolean" },
  view: { type: "boolean" },
  control: { type: "boolean" },
  list: { type: "boolean" },
  kill: { type: "string" },
  revoke: { type: "string" },
  open: { type: "boolean" },
  "no-open": { type: "boolean" },
  stop: { type: "boolean" },
  clipboard: { type: "boolean" },
  full: { type: "boolean" },
  "no-resume": { type: "boolean" },
  label: { type: "string", multiple: true },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const

type Option = keyof typeof OPTIONS

const SANDBOX: Option[] = ["no-share", "size", "network", "allow", "cpus", "allocated-cpus", "cpu-limit", "max-memory", "autoscale", "memory", "disk", "ttl", "idle", "image", "display", "region", "strict", "wait", "no-wait"]

/** how long a create waits in line for room on kyora cloud unless told otherwise: the most the server allows */
const DEFAULT_WAIT_S = 15 * 60
const COMMAND: Option[] = ["timeout", "env", "cwd", "stdin"]

/** which flags each verb takes, so a typo'd or misplaced flag fails loudly instead of doing nothing */
const VERBS: Record<string, Option[]> = {
  usage: [],
  run: ["name", ...SANDBOX, "os", "private-network", ...COMMAND, "dir", "no-git", "git", "git-depth", "git-base", "shards", "out", "to", "keep"],
  create: [...SANDBOX, "desktop-quality", "os", "arch", "stealth", "private-network", "name", "open"],
  new: [...SANDBOX, "private-network", "name", "env", "cwd", "clipboard"],
  attach: ["view", "clipboard"],
  rename: [],
  ttl: [],
  completion: [],
  __complete: [],
  resize: ["disk"],
  network: ["allow", "no-registries", "none"],
  snapshot: [...SANDBOX, "name", "full", "no-resume"],
  snapshots: [...SANDBOX, "name", "full", "no-resume"],
  restore: [...SANDBOX, "name", "no-resume"],
  ls: ["label"],
  exec: COMMAND,
  push: ["dest", "no-git", "git", "git-depth", "git-base", "shards"],
  pull: ["to"],
  rm: ["all", "yes"],
  health: [],
  images: ["node", "all", "name", "region", "from", "file", "package", "allow"],
  image: ["name", "region", "from", "file", "package", "allow"],
  nodes: [],
  regions: [],
  screenshot: ["out", "region", "scale"],
  computer: ["out", "screenshot", "modifiers", "repeat", "scale"],
  expose: ["name", "private", "public", "trusted", "list"],
  unexpose: [],
  domain: ["to", "page", "dcv"],
  networks: ["cidr"],
  shell: ["name", "view", "list", "kill", "env", "cwd", "clipboard"],
  share: ["control", "ttl", "list", "revoke", "socket", "xauthority", "quality", "mode", "keys", "record", "segment-seconds"],
  desktop: ["set", "no-open", "stop"],
  login: ["url", "org"],
  org: [],
  logout: ["url"],
  whoami: [],
}
const ALIASES: Record<string, string> = { ssh: "attach", list: "ls", destroy: "rm", delete: "rm" }

class UsageError extends Error {}

function usage(message: string): never {
  throw new UsageError(message)
}

const parse = (args: string[]) => parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true })
type Values = ReturnType<typeof parse>["values"]

function parseEnv(pairs: string[] = []): Record<string, string> | undefined {
  if (pairs.length === 0) return undefined
  const env: Record<string, string> = {}
  for (const pair of pairs) {
    const eq = pair.indexOf("=")
    const name = eq === -1 ? pair : pair.slice(0, eq)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) usage(`--env ${JSON.stringify(pair)}: expected NAME=value or NAME`)
    if (eq === -1) {
      const value = process.env[name]
      if (value === undefined) usage(`--env ${name}: $${name} is not set here`)
      env[name] = value
    } else env[name] = pair.slice(eq + 1)
  }
  return env
}

function desktopQuality(arg: string): DesktopQuality {
  const match = /^custom:(\d+):(\d+)$/.exec(arg)
  const value = match ? { preset: "custom", maxFps: Number(match[1]), maxMbps: Number(match[2]) } : { preset: arg }
  if (!isQuality(value)) usage("Use low, mid, high or custom:FPS:MBPS (10-30 FPS, 1-30 Mbps).")
  return value
}

function sandboxSpec(values: Values, { image: withImage = true }: { image?: boolean } = {}): CreateSpec {
  const network = values.network as Network | undefined
  if (network !== undefined && !NETWORKS.includes(network)) usage(`--network must be one of ${NETWORKS.join(", ")}`)
  const spec: CreateSpec = {}
  if (values["no-share"]) spec.shareable = false
  if (values.name !== undefined) spec.name = validName(values.name)
  if (values.size !== undefined) {
    const size = Object.hasOwn(SIZES, values.size) ? SIZES[values.size]! : usage("--size takes s, m, l or xl")
    Object.assign(spec, size)
  }
  if (network) spec.network = network
  if (values.allow !== undefined) {
    if (network === "open") usage("--allow requires --network none or registries")
    try { spec.egressAllow = userEgressAllow(values.allow, true) } catch (error) { usage(error instanceof Error ? error.message : String(error)) }
  }
  if (values.cpus) spec.vcpus = positiveInt(values.cpus, "--cpus")
  for (const [flag, field] of [["allocated-cpus", "allocatedVcpus"], ["cpu-limit", "cpuLimit"]] as const) {
    if (values[flag] !== undefined) {
      const value = Number(values[flag])
      if (!Number.isFinite(value) || value < 0.05) usage(`--${flag} must be at least 0.05`)
      spec[field] = value
    }
  }
  if (values["max-memory"]) spec.maxMemoryMb = memoryMb(values["max-memory"])
  if (values.autoscale) spec.autoscale = true
  if (values.memory) spec.memoryMb = memoryMb(values.memory)
  if (values.disk) spec.diskGb = diskGb(values.disk)
  if (values.ttl) spec.ttlSeconds = values.ttl === "none" ? 0 : parseSeconds(values.ttl, "--ttl")
  if (values.idle) spec.idleSeconds = values.idle === "none" ? 0 : parseSeconds(values.idle, "--idle")
  // an agent's wrapper sets KYORA_VMS_IMAGE once; --image still wins for one call
  if (values.os !== undefined && values.os !== "linux" && values.os !== "macos" && values.os !== "windows") usage("--os is linux, macos or windows")
  const guest = values.os === "macos" || values.os === "windows" ? values.os : null
  if (guest) spec.os = guest
  if (values.stealth) {
    if (guest === "macos") usage("--stealth requires Linux or Windows")
    spec.stealth = true
  }
  if (values.arch !== undefined) {
    if (values.arch !== "arm64" || guest || values.stealth) usage("--arch arm64 is for Linux sandboxes without stealth")
    spec.arch = "arm64"
  }
  // KYORA_VMS_IMAGE names a Linux image: a macOS, Windows, arm64 or stealth sandbox boots its own unless --image says otherwise
  const image = withImage ? values.image ?? (guest || spec.arch || spec.stealth ? undefined : process.env.KYORA_VMS_IMAGE?.trim() || undefined) : undefined
  if (spec.stealth && (image === undefined || image === "desktop")) {
    if (guest === "windows") spec.image = WINDOWS_DESKTOP
  } else if (image !== undefined) {
    if (!IMAGE_PATTERN.test(image) && !isImageId(image) && !isPinnedRef(image)) usage(`${values.image === undefined ? "KYORA_VMS_IMAGE" : "--image"} must be a short lowercase name, e.g. desktop, or one of your account's images: name, name@N, name@sha256:… or img_…`)
    const system = guest || spec.arch || spec.stealth ? imageSystem(image) : null
    if (system && system !== (guest ?? "linux")) usage(`--image ${image} is a ${SYSTEMS[system]} image, and this sandbox is ${SYSTEMS[guest ?? "linux"]}`)
    // a name kyora.image.lock pins here boots the pinned version, never whatever is newest; the lock pins account images, which are Linux x64
    try { spec.image = guest || spec.arch || spec.stealth ? image : lockedImage(image, process.cwd(), note) } catch (error) { usage(error instanceof Error ? error.message : String(error)) }
  }
  if (values["desktop-quality"] !== undefined) spec.desktopQuality = desktopQuality(values["desktop-quality"])
  if (values.display !== undefined) {
    spec.display = parseDisplay(values.display)
    if (guest === "windows" && spec.image !== WINDOWS_DESKTOP) usage("To set a Windows display size, use --image windows-desktop.")
  }
  // like the image: an agent's wrapper sets KYORA_VMS_REGION once, --region wins for one call
  const region = values.region ?? (process.env.KYORA_VMS_REGION?.trim() || undefined)
  if (region !== undefined) {
    if (!REGION_PATTERN.test(region)) usage(`${values.region === undefined ? "KYORA_VMS_REGION" : "--region"} must be a region id, e.g. eu, us or apac, or global`)
    spec.region = region
  }
  if (values.strict) note("--strict does nothing any more: --region <id> keeps a create in that region, and none (or --region global) lets it run in the nearest region with room")
  return spec
}

/** an org's handle on kyora cloud */
const ORG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/

/** kyora cloud's region ids */
const REGION_PATTERN = /^[a-z][a-z0-9-]{1,23}$/

/** kyora-vmd's and the platform's rule for image names */
const SYSTEMS = { linux: "Linux", macos: "macOS", windows: "Windows" } as const

// the system of kyora's own images, by name; null for any other, which only the server knows
const imageSystem = (image: string): keyof typeof SYSTEMS | null =>
  /^macos-\d+(?:-desktop)?$/.test(image) ? "macos" : /^windows-(?:ci|desktop)$/.test(image) ? "windows" : image === "desktop" ? "linux" : null

const IMAGE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** seconds a create may wait in line for room: --wait, 0 for --no-wait, else the default */
function waitSeconds(values: Values): number {
  if (values["no-wait"] && values.wait !== undefined) usage("--wait and --no-wait don't go together")
  if (values["no-wait"]) return 0
  return values.wait === undefined ? DEFAULT_WAIT_S : parseSeconds(values.wait, "--wait")
}

/** how an upload is split and sent: --shards, and KYORA_VMS_PARTS_IN_FLIGHT for trying more (or fewer) parts in flight than the default */
function uploadOptions(values: Values): { shards?: number; partsInFlight?: number } {
  const options: { shards?: number; partsInFlight?: number } = {}
  if (values.shards !== undefined) {
    options.shards = positiveInt(values.shards, "--shards")
    if (options.shards > MAX_SHARDS) usage(`--shards takes at most ${MAX_SHARDS}`)
  }
  const parts = process.env.KYORA_VMS_PARTS_IN_FLIGHT?.trim()
  if (parts) {
    options.partsInFlight = positiveInt(parts, "KYORA_VMS_PARTS_IN_FLIGHT")
    if (options.partsInFlight > 32) usage("KYORA_VMS_PARTS_IN_FLIGHT takes at most 32")
  }
  return options
}

/** --git and what bounds it; null when none of them was given */
function historyOptions(values: Values): HistoryOptions | null {
  const depth = values["git-depth"]
  const base = values["git-base"]
  if (!values.git && depth === undefined && base === undefined) return null
  if (values["no-git"]) usage("--git sends the history git has, so it does not go with --no-git")
  const options: HistoryOptions = { maxBytes: gitMax() }
  if (depth !== undefined) options.depth = positiveInt(depth, "--git-depth")
  if (base !== undefined) {
    if (!base.trim() || base.startsWith("-")) usage(`--git-base takes a commit or ref, such as origin/main, not ${JSON.stringify(base)}`)
    options.base = base.trim()
  }
  return options
}

async function execRequest(values: Values, cmd: string[]): Promise<ExecRequest> {
  if (cmd.length === 0) usage("no command: put it after --, e.g. `kyora vms run -- cargo build --release`")
  const request: ExecRequest = { cmd, cwd: values.cwd ? remotePath(values.cwd) : WORK }
  const env = parseEnv(values.env)
  if (env) request.env = env
  if (values.timeout) request.timeoutSeconds = parseSeconds(values.timeout, "--timeout")
  if (values.stdin) request.stdin = await stdinText()
  return request
}

/** `kyora vms …`, which `kyora-vms …` also is */
export async function vmsMain(argv: string[]): Promise<number> {
  if (argv[0] === "top") return topCommand(argv.slice(1))
  // kyora session …: a command group of its own
  if (argv[0] === "session") return sessionMain(argv.slice(1))
  // kyora vms storage …: managed object storage
  if (argv[0] === "storage") return storageMain(argv.slice(1))
  if (argv[0] === "tokens") return tokensMain(argv.slice(1))
  const split = argv.indexOf("--")
  const head = split === -1 ? argv : argv.slice(0, split)
  let tail = split === -1 ? null : argv.slice(split + 1)

  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(head)
  } catch (error) {
    const hint = tail === null ? " (options for the remote command go after --)" : ""
    usage(`${(error as Error).message}${hint}`)
  }
  const { values } = parsed
  let [rawVerb, ...positionals] = parsed.positionals
  const bare = !rawVerb && !values.help && !values.version && Boolean(process.stdin.isTTY && process.stdout.isTTY)
  if (bare) rawVerb = "ls"
  if (values.version || values.help || !rawVerb || rawVerb === "help") {
    console.log(values.version ? VERSION : HELP)
    return 0
  }

  const verb = ALIASES[rawVerb] ?? rawVerb
  const targets = sandboxArgs(verb, positionals, tail)
  positionals = targets.positionals
  tail = targets.tail
  const allowed = VERBS[verb] ?? usage(`unknown command "${rawVerb}"; run \`kyora vms --help\``)
  for (const name of Object.keys(values) as Option[]) {
    if (name !== "json" && !allowed.includes(name)) usage(`${verb} does not take --${name}`)
  }
  // `computer <id> type -- -n` types "-n": what follows -- is the action's, not kyora's options
  const takesCommand = verb === "run" || verb === "exec" || verb === "computer" || verb === "shell" || verb === "new"
  if (tail !== null && !takesCommand) usage(`${verb} takes no command after --`)
  const asJson = Boolean(values.json)

  if (verb === "completion") {
    if (positionals.length !== 1) usage("completion takes bash, zsh or fish")
    console.log(completion(positionals[0]!))
    return 0
  }

  const config = await loadConfig()
  if (bare && !config.key) {
    console.log(HELP)
    note("run kyora vms login to get started")
    return 0
  }
  const api = new VmsClient(config)
  const wanted = values["private-network"] === undefined ? undefined : parsePrivateNetworks(values["private-network"], usage)
  // built once, after the verb's own checks: the spec's flags first, then its network names looked up
  let built: Promise<CreateSpec> | undefined
  const spec = () => (built ??= (async () => {
    const base = sandboxSpec(values)
    return wanted ? { ...base, ...(await resolvePrivateNetworks(api, wanted)) } : base
  })())

  const ergonomic = await ergonomicCommand(api, { verb, positionals, tail, json: asJson, values, spec, wait: () => waitSeconds(values), env: () => parseEnv(values.env), usage })
  if (ergonomic !== undefined) return ergonomic

  switch (verb) {
    case "usage":
      if (positionals.length) usage("usage takes no arguments")
      return usageCommand(api, asJson)
    case "__complete":
      console.log((await completionNames(api, `${config.url}:${config.key ?? ""}`)).join("\n"))
      return 0
    case "expose": {
      const [id, portText, extra] = positionals
      if (extra || (values.private && values.public) || (values.list ? portText || values.name || values.private || values.public || values.trusted : !id || !portText)) usage("usage: kyora vms expose <sandbox> <port> [--name label] [--public] [--trusted], or expose [<sandbox>] --list")
      if (values.list) {
        const ports = await api.ports(id)
        if (asJson) console.log(JSON.stringify({ ports }))
        else for (const port of ports) console.log(`${port.url}  ${port.port}  ${port.private ? "private" : "public"}${port.trusted ? "  trusted" : ""}${port.running === false ? "  not running" : ""}`)
      } else {
        const port = positiveInt(portText!, "port")
        if (port > 65535) usage("port must be 1-65535")
        const result = await api.expose(id!, port, { name: values.name, public: values.public, trusted: values.trusted })
        console.log(asJson ? JSON.stringify(result) : result.url)
      }
      return 0
    }
    case "snapshot":
    case "snapshots":
    case "restore": {
      const restoreRequested = verb === "restore" || positionals[0] === "restore"
      let spec: CreateSpec | undefined
      if (restoreRequested) {
        if (values.image !== undefined) usage("restore boots the snapshot's image; --image does not go with restore")
        // the snapshot's image boots: KYORA_VMS_IMAGE and kyora.image.lock aren't asked
        spec = sandboxSpec(values, { image: false })
      }
      return snapshotCommand(api, { verb, positionals, json: asJson, full: Boolean(values.full), name: values.name, ttl: values.ttl, noWait: Boolean(values["no-wait"]), noResume: Boolean(values["no-resume"]), given: Object.keys(values), ...(spec ? { spec } : {}), ...(restoreRequested ? { wait: waitSeconds(values) } : {}) }, usage)
    }
    case "domain":
      return domainCommand(api, { positionals, to: values.to, page: values.page, dcv: values.dcv, json: asJson }, usage)
    case "networks":
      return networksCommand(api, { positionals, cidr: values.cidr, json: asJson }, usage)
    case "unexpose": {
      const [id, label, extra] = positionals
      if (!id || extra) usage("usage: kyora vms unexpose [<sandbox>] <label>")
      if (label) await api.unexpose(id, label)
      else await api.releaseName(id)
      if (asJson) console.log(JSON.stringify({ released: true, label: label ?? id }))
      return 0
    }
    case "run": {
      if (tail !== null && positionals.length > 0) usage(`unexpected ${positionals.join(" ")} before --`)
      const dir = resolve(values.dir ?? ".")
      const outs = (values.out ?? []).map((out) => remotePath(out))
      const upload = uploadOptions(values)
      const history = historyOptions(values)
      if (values.os === "windows") {
        const inWork = (path: string) => path === WORK || path.startsWith(`${WORK}/`)
        for (const out of outs) {
          if (!inWork(out)) usage(`--out ${out}: a Windows sandbox has files under /work only`)
          if (/[\\:]/.test(out)) usage(`--out ${out}: write it with /, below /work, e.g. target/release/app.exe`)
        }
        if (values.cwd && !inWork(remotePath(values.cwd))) usage(`--cwd ${values.cwd}: a Windows sandbox has no /tmp; use a path under /work`)
        if (history) usage("--git sets up .git with sh, which a Windows sandbox doesn't have")
      }
      const wait = waitSeconds(values)
      const request = await execRequest(values, tail ?? positionals)
      return run(api, {
        dir,
        git: !values["no-git"],
        history,
        spec: await spec(),
        wait,
        exec: request,
        outs,
        to: resolve(values.to ?? dir),
        keep: Boolean(values.keep),
        json: asJson,
        upload,
      })
    }
    case "exec": {
      const [id, ...rest] = positionals
      if (!id) usage("exec needs a sandbox id: kyora vms exec <id> -- <cmd…>")
      if (tail !== null && rest.length > 0) usage(`unexpected ${rest.join(" ")} before --`)
      const request = await execRequest(values, tail ?? rest)
      return exec(api, await resolveTarget(api, id), request, asJson)
    }
    case "create": {
      if (positionals.length > 1 || (positionals.length > 0 && values.name !== undefined)) usage("usage: kyora vms create [name] [options]")
      const name = positionals.length ? validName(positionals[0]!) : undefined
      const wait = waitSeconds(values)
      const made = await spec()
      if (name !== undefined) made.name = name
      return create(api, made, wait, asJson, Boolean(values.open))
    }
    case "resize": {
      const [id, extra] = positionals
      if (!id || extra || !values.disk) usage("usage: kyora vms resize <id> --disk <size>")
      const sandbox = await api.resize(id, diskGb(values.disk))
      console.log(asJson ? JSON.stringify(sandbox) : `${sandbox.id}: ${sandbox.diskGb}G disk`)
      return 0
    }
    case "network": {
      const [id, extra] = positionals
      if (!id || extra || (values.none && values["no-registries"]) || (!values.none && !values.allow && !values["no-registries"])) usage("usage: kyora vms network <id> --allow HOST... [--no-registries], or --none")
      let hosts: string[] | undefined
      try { hosts = values.allow === undefined ? values.none ? [] : undefined : userEgressAllow(values.allow, true) } catch (error) { usage(error instanceof Error ? error.message : String(error)) }
      const policy = await api.network(id, { ...(hosts ? { egressAllow: hosts } : {}), ...(values.none || values["no-registries"] ? { network: "none" } : {}) })
      console.log(JSON.stringify(policy))
      return 0
    }
    case "ls":
      if (positionals.length > 1) usage("ls takes at most one sandbox id")
      if (values.label !== undefined) {
        if (positionals.length) usage("ls --label takes no sandbox")
        const labels: Record<string, string> = Object.create(null)
        for (const pair of values.label) {
          const eq = pair.indexOf("=")
          if (eq <= 0) usage("--label takes key=value")
          if (Object.hasOwn(labels, pair.slice(0, eq))) usage(`--label ${pair.slice(0, eq)} is given twice`)
          labels[pair.slice(0, eq)] = pair.slice(eq + 1)
        }
        return list(api, undefined, asJson, await api.list({ labels }))
      }
      if (bare) {
        const sandboxes = await api.list()
        await list(api, undefined, asJson, sandboxes)
        if (!asJson) console.log(sandboxes.length ? "back in: kyora vms attach <name> · fresh VM: kyora vms new" : "start a fresh VM: kyora vms new [name] · detach with ~. after Enter")
        return 0
      }
      return list(api, positionals.length ? await resolveTarget(api, positionals[0]!) : undefined, asJson)
    case "push": {
      const [id, dir = ".", extra] = positionals
      if (!id || extra) usage("usage: kyora vms push <id> [dir] [--dest /work]")
      const options = {
        dir: resolve(dir),
        git: !values["no-git"],
        dest: remotePath(values.dest ?? WORK),
        upload: uploadOptions(values),
        history: historyOptions(values),
        json: asJson,
      }
      return pushDir(api, id, options)
    }
    case "pull": {
      const [id, ...paths] = positionals
      if (!id || paths.length === 0) usage("usage: kyora vms pull <id> <path>… [--to dir]")
      return pullPaths(api, await resolveTarget(api, id), paths.map((path) => remotePath(path)), resolve(values.to ?? "."), asJson)
    }
    case "rm": {
      if (Boolean(values.all) === (positionals.length > 0)) usage("usage: kyora vms rm <name|id>… or kyora vms rm --all")
      if (values.all) {
        if (!values.yes && !(process.stdin.isTTY && process.stdout.isTTY)) usage("rm --all needs --yes without a TTY")
        const sandboxes = await api.list()
        if (!values.yes && !await confirmAll(sandboxes.length)) return 0
        return remove(api, sandboxes.map((s) => s.id), false, asJson, Object.fromEntries(sandboxes.map((s) => [s.id, s.name ?? s.id])))
      }
      const ids: string[] = []
      const labels: Record<string, string> = {}
      for (const input of positionals) {
        const id = await resolveDestructiveTarget(api, input)
        ids.push(id)
        labels[id] = input
      }
      return remove(api, [...new Set(ids)], false, asJson, labels)
    }
    case "screenshot": {
      const [id, extra] = positionals
      if (!id || extra) usage("usage: kyora vms screenshot <id> [-o file.png] [--region x,y,w,h] [--scale F]")
      if ((values.out ?? []).length > 1) usage("screenshot takes one -o")
      return screenshot(api, await resolveTarget(api, id), { out: values.out?.[0], region: values.region, scale: values.scale, json: asJson })
    }
    case "computer": {
      const [id, name, ...rest] = positionals
      if (!id || !name) usage("usage: kyora vms computer <id> <action> [args…], e.g. computer <id> left_click 640 400")
      if ((values.out ?? []).length > 1) usage("computer takes one -o")
      const repeat = values.repeat === undefined ? undefined : positiveInt(values.repeat, "--repeat")
      const action = computerAction(name, [...rest, ...(tail ?? [])], {
        modifiers: values.modifiers,
        repeat,
        screenshot: Boolean(values.screenshot),
        scale: values.scale === undefined ? undefined : parseScale(values.scale),
      })
      return computer(api, await resolveTarget(api, id), action, { out: values.out?.[0], json: asJson })
    }
    case "share": {
      const [target, stream, extra] = positionals
      for (const [name, value] of Object.entries(values)) if (typeof value === "string" && !value.trim()) usage(`--${name} needs a value`)
      if (values.control) {
        if (!target || positionals.length !== 2 || stream !== "screen" || Object.keys(values).some((name) => name !== "control" && name !== "json" && name !== "ttl")) usage("usage: kyora vms share <sandbox> screen --control [--ttl 2h] [--json]")
        const ttl = values.ttl ? parseSeconds(values.ttl, "--ttl") : undefined
        if (ttl !== undefined && ttl > 86400) usage("share --ttl is at most 24h")
        const id = await resolveTarget(api, target)
        const link = await controlLink(api, id, ttl)
        if (!link.id) note(`Durable control links aren't enabled for this account, so this link must be opened within 60 s${ttl === undefined ? "" : " and --ttl did not apply"}. Anyone who opens it in time gets full control. End all desktop sessions with kyora vms desktop ${id} --stop`)
        else if (!asJson) note(`Anyone with this link has full control until ${link.expiresAt}. End it with kyora vms share ${id} --revoke ${link.id}`)
        if (asJson) printJson({ url: link.url, control: true, sandboxId: id, ...(link.id ? { id: link.id, expiresAt: link.expiresAt } : {}) })
        else console.log(link.url)
        return 0
      }
      if (!target || extra || (values.list && values.revoke) || ((values.list || values.revoke) && (stream || values.ttl))) usage("usage: kyora vms share <sandbox> screen|tty:<session> [--ttl 2h], or --list, or --revoke <id>")
      const tty = stream?.startsWith("tty:") ? stream.slice(4) : undefined
      if (!values.list && !values.revoke && stream !== "screen" && (!tty || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(tty))) usage("share takes screen or tty:<existing-session>")
      const ttlSeconds = values.ttl ? parseSeconds(values.ttl, "--ttl") : undefined
      // another X server in the sandbox, by its socket (kyora checks it when a viewer connects, not now)
      if ((values.socket || values.xauthority || values.quality || values.mode || values.keys || values.record) && stream !== "screen") usage("--socket, --xauthority, --quality, --mode, --keys and --record are a screen share's")
      if (values.mode !== undefined && values.mode !== "vnc" && values.mode !== "broadcast") usage("--mode is vnc (the default: RFB for each viewer) or broadcast (encoded once, for an audience)")
      if (values.keys !== undefined && values.keys !== "masked" && values.keys !== "full") usage("--keys is masked (the default: that a key was pressed, never which) or full (the characters typed)")
      if (values.keys === "full" && values.mode === "vnc") usage("--keys full is a broadcast's: use it with --mode broadcast")
      // a recording of the broadcast into one of your storage buckets, under a prefix: BUCKET or BUCKET/PREFIX (it is a broadcast's own stream)
      if (values.record !== undefined && values.mode === "vnc") usage("--record keeps a broadcast: use it with --mode broadcast (or no --mode)")
      const slash = values.record?.indexOf("/") ?? -1
      // the recording's segment length: shorter, a fresher live playlist (and more objects)
      const segment = values["segment-seconds"]
      if (segment !== undefined && values.record === undefined) usage("--segment-seconds goes with --record")
      if (segment !== undefined && (!/^\d{1,2}$/.test(segment) || Number(segment) < 2 || Number(segment) > 10)) usage("--segment-seconds is a whole number of seconds from 2 to 10 (default 10)")
      const record = values.record === undefined ? undefined : {
        ...(slash < 0 ? { bucket: values.record } : { bucket: values.record.slice(0, slash), ...(values.record.slice(slash + 1) ? { prefix: values.record.slice(slash + 1) } : {}) }),
        ...(segment !== undefined ? { segmentSeconds: Number(segment) } : {}),
      }
      if (record && !/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(record.bucket)) usage("--record takes a bucket of yours (kyora vms storage ls), and a prefix in it: BUCKET or BUCKET/PREFIX")
      if (values.xauthority && !values.socket) usage("--xauthority needs --socket")
      for (const [flag, path] of [["--socket", values.socket], ["--xauthority", values.xauthority]] as const) {
        if (path !== undefined && (!path.startsWith("/") || path.split("/").slice(1).some((part) => part === "" || part === "." || part === ".."))) usage(`${flag} takes the absolute path of the X server's ${flag === "--socket" ? "socket" : "xauthority file"}`)
      }
      if (values.quality !== undefined && values.quality !== "high" && values.quality !== "low") usage("--quality is high (the default) or low")
      const display = values.socket ? { socket: values.socket, ...(values.xauthority ? { xauthority: values.xauthority } : {}) } : undefined
      if (ttlSeconds !== undefined && ttlSeconds > 86400) usage("share --ttl is at most 24h")
      if (values.revoke && !/^share_[A-Za-z0-9_-]{16}$/.test(values.revoke)) usage("--revoke takes the share id from --list")
      const id = await (values.revoke ? resolveDestructiveTarget(api, target) : resolveTarget(api, target))
      if (values.list) {
        const listed = await api.listShares(id)
        if (asJson) printJson(listed)
        else for (const share of listed.shares) console.log(`${share.id}  ${share.control ? "control" : share.stream === "tty" ? `tty:${share.session}` : share.display ? `screen:${share.display.socket}` : "screen"}${share.quality === "low" ? " (low)" : ""}${share.mode === "broadcast" ? " (broadcast)" : ""}${share.keys === "full" ? " (keys full)" : ""}${share.recording ? ` (recording ${share.recording.state}: ${share.recording.bucket}/${share.recording.path})` : ""}  ${share.expiresAt}`)
      } else if (values.revoke) {
        await api.revokeShare(id, values.revoke)
        if (asJson) printJson({ revoked: values.revoke })
        else note(`ended ${values.revoke}`)
      } else {
        // a recording is a broadcast's: --record alone asks for one
        const mode = values.mode === "broadcast" || values.mode === "vnc" ? values.mode : record ? "broadcast" : undefined
        const share = await api.createShare(id, { stream: tty ? "tty" : "screen", ...(tty ? { session: tty } : {}), ...(display ? { display } : {}), ...(values.quality === "low" ? { quality: "low" as const } : {}), ...(mode ? { mode } : {}), ...(values.keys === "full" || values.keys === "masked" ? { keys: values.keys } : {}), ...(record ? { record } : {}), ...(ttlSeconds === undefined ? {} : { ttlSeconds }) })
        if (asJson) printJson(share)
        else console.log(share.url)
      }
      return 0
    }
    case "desktop": {
      if (positionals[0] === "quality" && positionals.length === 2) {
        if (values.stop || values["no-open"]) usage("desktop quality cannot open or stop the desktop")
        const requested = values.set === undefined ? undefined : desktopQuality(values.set)
        const id = await resolveTarget(api, positionals[1]!)
        const current = await api.desktopQuality(id)
        const state = requested ? await api.desktopQuality(id, { requested, revision: current.revision }) : current
        if (asJson) printJson(state)
        else {
          const value = state.requested
          console.log((value.preset === "custom" ? `custom ${value.maxFps} FPS, ${value.maxMbps} Mbps` : value.preset) + (state.applied ? "" : " (pending)"))
        }
        return 0
      }
      if (values.set !== undefined) usage("usage: kyora vms desktop quality <sandbox> --set low|mid|high|custom:FPS:MBPS")
      const [target] = positionals
      if (positionals.length !== 1 || !target || (values.stop && values["no-open"])) usage("usage: kyora vms desktop <sandbox> [--no-open], or desktop <sandbox> --stop")
      if (values.stop) {
        await api.endDesktop(await resolveDestructiveTarget(api, target))
        if (asJson) printJson({ ended: true })
        else note("the desktop link is ended")
        return 0
      }
      const link = await api.openDesktop(await resolveTarget(api, target))
      if (asJson) {
        printJson(link)
        return 0
      }
      console.log(link.url)
      showSignIn(link, !values["no-open"])
      return 0
    }
    case "shell": {
      let [id, extra] = positionals
      if (!id || extra) usage("usage: kyora vms shell <id> [--name NAME] [--view] [-- cmd…], or shell <id> --list | --kill NAME")
      const name = values.name ?? "main"
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(name)) usage("--name takes 1-32 characters of A-Z, a-z, 0-9, _ and -, starting with a letter or digit")
      if (values.list || values.kill !== undefined) {
        if (values.list && values.kill !== undefined) usage("--list and --kill don't go together")
        if (tail !== null || values.view || values.env || values.cwd || values.name || values.clipboard) usage(`--${values.list ? "list" : "kill"} takes nothing else`)
        if (values.list) return listSessions(api, await resolveTarget(api, id), asJson)
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(values.kill!)) usage("--kill takes a session's name")
        return killSession(api, await resolveDestructiveTarget(api, id), values.kill!, asJson)
      }
      if (asJson) usage("shell is interactive; --json goes with --list or --kill")
      if ((values.env || values.cwd) && tail === null) usage("--env and --cwd are for the window a command runs in: put it after --")
      if (tail !== null && tail.length === 0) usage("nothing after --; give the command to run, e.g. kyora vms shell <id> -- claude")
      const env = parseEnv(values.env)
      id = await resolveTarget(api, id)
      const sandbox = await api.get(id)
      return shell(api, id, {
        sandboxName: sandbox.name,
        name,
        control: !values.view,
        ...(tail ? { cmd: tail } : {}),
        ...(values.cwd ? { cwd: remotePath(values.cwd) } : {}),
        ...(env ? { env } : {}),
        clipboard: Boolean(values.clipboard) || process.env.KYORA_VMS_CLIPBOARD === "1",
      })
    }
    case "health":
      return health(api, config, asJson)
    case "images": {
      const [sub, profile, extra] = positionals
      // `images <sub>` is `image <sub>`, but for the fleet's list and the admin rebuild of a profile on machines
      const fleet = sub === undefined || (sub === "build" && (values.node !== undefined || values.all))
      if (!fleet) {
        if (values.node !== undefined || values.all) usage("--node and --all go with images build <profile>")
        return imageCommand(api, positionals, { name: values.name, region: values.region, from: values.from, file: values.file, package: values.package, allow: values.allow }, asJson, usage)
      }
      if (values.name !== undefined || values.region !== undefined || values.from !== undefined || values.file !== undefined || values.package !== undefined || values.allow !== undefined) usage("usage: kyora vms images [--json], or images build <profile> --node <name> | --all")
      if (sub === "build") {
        if (!profile || extra || (Boolean(values.node) === Boolean(values.all))) usage("usage: kyora vms images build <profile> --node <name> | --all")
        const response = await api.buildImage(profile, values.node)
        const result = await response.json() as { builds: Array<{ machine: string; accepted: boolean; error?: unknown }> }
        if (asJson) await json(result)
        else for (const build of result.builds) await write(process.stdout, `${build.machine}: ${build.accepted ? "build accepted" : JSON.stringify(build.error)}\n`)
        return result.builds.every((build) => build.accepted) ? 0 : FAILED
      }
      const response = await api.images()
      const result = await response.json() as { images: Array<{ name: string; regions: Array<{ region: string; available: boolean; building: boolean; unknown: boolean; machines?: Array<{ machine: string; present: boolean | null; version: string | null; hash: string | null; builtAt: string | null; building: boolean }> }> }> }
      if (asJson) await json(result)
      else for (const image of result.images) for (const region of image.regions) {
        await write(process.stdout, `${image.name}  ${region.region}  ${region.available ? "available" : region.building ? "building" : region.unknown ? "unknown" : "missing"}\n`)
        for (const machine of region.machines ?? []) await write(process.stdout, `  ${machine.machine}  ${machine.present ? "present" : machine.present === null ? "unknown" : "missing"}${machine.building ? " (building)" : ""}  ${machine.version ?? ""}  ${machine.hash ?? ""}  ${machine.builtAt ?? ""}\n`)
      }
      return 0
    }
    case "image":
      return imageCommand(api, positionals, { name: values.name, region: values.region, from: values.from, file: values.file, package: values.package, allow: values.allow }, asJson, usage)
    case "nodes":
      if (positionals.length > 0) usage(`nodes takes no arguments, got ${positionals.join(" ")}`)
      return nodes(api, asJson)
    case "regions": {
      const [sub, id, extra] = positionals
      if (sub !== undefined && (sub !== "default" || !id || extra !== undefined)) usage("usage: kyora vms regions, or kyora vms regions default <id>|global")
      if (id !== undefined && id !== "auto" && !REGION_PATTERN.test(id)) usage("regions default takes a region id, e.g. eu, or global")
      return regions(api, positionals, asJson)
    }
    case "whoami":
      if (positionals.length > 0) usage(`whoami takes no arguments, got ${positionals.join(" ")}`)
      return whoami(api, config, asJson)
    case "org": {
      const [sub, ref, extra] = positionals
      if ((sub === "ls" || sub === "list") && ref === undefined) return orgList(api, config, asJson)
      if (sub === "use" && ref !== undefined && extra === undefined) {
        if (!ORG_PATTERN.test(ref) && !["personal", "-", "me"].includes(ref)) usage("org use takes an org's handle (kyora vms org ls), or personal")
        return orgUse(config, ref, asJson)
      }
      return usage("usage: kyora vms org ls, or kyora vms org use <org>|personal")
    }
    case "login":
    case "logout": {
      if (positionals.length > 0) usage(`${verb} takes no arguments, got ${positionals.join(" ")} (the server goes in --url)`)
      const url = values.url ? checkUrl(values.url, "--url") : config.url
      if (verb === "logout") return logout(url, config, asJson)
      // signing in needs no key, and must not send one that belongs to some other server
      if (values.org !== undefined && !ORG_PATTERN.test(values.org)) usage("--org takes an org's handle, e.g. acme")
      return login(new VmsClient({ ...config, url, key: null, keySource: null }), config, asJson, values.org)
    }
  }
  return usage(`unknown command "${rawVerb}"`)
}

/** the note that follows a failure: where its command's usage is */
export function usageHint(error: unknown): string | null {
  if (error instanceof UsageError || error instanceof ComputerUsage) return "run `kyora vms --help` for usage"
  if (error instanceof SessionUsage) return "run `kyora session --help` for usage"
  if (error instanceof StorageUsage) return "run `kyora vms storage --help` for usage"
  if (error instanceof TokenUsage) return "run `kyora vms tokens --help` for usage"
  return null
}
