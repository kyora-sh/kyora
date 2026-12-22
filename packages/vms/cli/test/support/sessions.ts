import { afterEach, beforeEach } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, writeFileSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { type ExecBody, type FakeVmd, removeTree, startFakePlatform, startFakeVmd } from "./fake-vmd"
import { baseEnv, cli, KYORA_ENTRY, platformEnv, sh, spawnCli, WINDOWS, write } from "./fixtures"

export const SESSION = "0f2b3c4d-1111-4222-8333-944455556666"
export const VERSION = "2.1.287"
export const MODEL = "claude-opus-5-5"

export let root: string
/** the laptop's HOME, its repo, and programs only the laptop has */
export let home: string
export let repo: string
export let bin: string
export let vmd: FakeVmd
/** every exec as the CLI asked for it */
export let execs: ExecBody[]
export let cloud: FakeSessions
/** the laptop's path of the repo, by the sandbox it went to */
let roots: Map<string, string>

export interface Json {
  [key: string]: any
}

interface FakeSessions {
  /** "METHOD path" and body of every sessions and credentials call the laptop made */
  calls: { route: string; body: Json | null }[]
  sessions: Map<string, Json>
  /** the last checkpoint the VM reported, by session */
  checkpoints: Map<string, Uint8Array>
  maxTtlSeconds: number
  credentials: Map<string, Json>
  /** what the credential's `return` hands back */
  returned: (slot: string) => string
  /** plays the 409 of a login the broker refreshed */
  refuse: (slot: string) => boolean
}

/** a session token looks like this; no output may ever show one */
export const SESSION_TOKEN = "kys_test_9d8c7b6a5f4e3d2c1b0a"

export function useSessions(kind: "platform" | "vmd" = "platform") {
  beforeEach(async () => {
    // not under /tmp: a VM can't have the repo at a path of its own trees
    root = await realpath(await mkdtemp(WINDOWS ? join(tmpdir(), "kyora-sessions-") : "/var/tmp/kyora-sessions-"))
    home = join(root, "home")
    repo = join(root, "repo")
    bin = join(root, "laptop-bin")
    execs = []
    cloud = { calls: [], sessions: new Map(), checkpoints: new Map(), maxTtlSeconds: 8 * 3600, credentials: new Map(), returned: () => "", refuse: () => false }
    vmd = kind === "platform" ? await startFakePlatform({ respond: sessionRoutes, guest }) : await startFakeVmd({ guest })
    await write(home, ".keep", "")
    roots = new Map()
    // the laptop's own keychain and GitHub login are never asked
    for (const name of ["security", "gh"]) await write(bin, name, "#!/bin/sh\nexit 1\n", 0o755)
    await vmPrograms()
  })

  afterEach(async () => {
    await vmd.stop()
    // an agent still at its gate ends once this is gone
    await removeTree(root)
  })
}

export function env(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const make = vmd.kind === "platform" ? platformEnv : baseEnv
  // the keychain is never read, and only what the test names is on PATH before the system's
  return make(vmd.url, { HOME: home, PATH: `${bin}${delimiter}${process.env.PATH}`, KYORA_SWITCH_NO_KEYCHAIN: "1", ...extra })
}

export const kyora = (args: string[], options: { cwd?: string; stdin?: string; env?: Record<string, string | undefined> } = {}) =>
  cli(args, { entry: KYORA_ENTRY, cwd: options.cwd ?? (existsSync(repo) ? repo : root), stdin: options.stdin, env: env(options.env) })

export const spawnKyora = (args: string[]) => spawnCli(args, { entry: KYORA_ENTRY, cwd: repo, env: env() })

/** what a command printed with --json, once it ended with `code` */
export async function kyoraJson(args: string[], code = 0): Promise<Json> {
  const result = await kyora([...args, "--json"])
  if (result.code !== code) throw new Error(`kyora ${args.join(" ")} exited ${result.code}, not ${code}: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

// ── the laptop ──────────────────────────────────────────────────────────────

/** a repo with a commit and a dirty worktree: modified, partly staged, untracked, ignored, deleted */
export async function makeRepo(at = repo): Promise<void> {
  sh(["git", "init", "-q", "-b", "main", at])
  await write(at, ".gitignore", "secret.env\nbuild/\n")
  await write(at, "src/app.ts", "export const a = 1\n")
  await write(at, "README.md", "hello\n")
  await write(at, "gone.txt", "to be deleted\n")
  sh(["git", "add", "-A"], at)
  sh(["git", "commit", "-q", "-m", "first"], at)
  await write(at, "src/app.ts", "export const a = 2\n")
  await write(at, "README.md", "hello, staged\n")
  sh(["git", "add", "README.md"], at)
  await write(at, "README.md", "hello, staged and then edited\n")
  await write(at, "notes/todo.md", "untracked\n")
  await write(at, "secret.env", "TOKEN=nope\n")
  await write(at, "build/out.js", "ignored\n")
  await rm(join(at, "gone.txt"))
}

export const git = (...args: string[]) => sh(["git", ...args], repo)
export const rev = (ref: string) => git("rev-parse", ref)
export const hasRef = (ref: string) => git("for-each-ref", "--format=%(refname)", ref) !== ""

/** everything about the checkout a session must never change */
export const checkout = async (at = repo) => ({
  head: sh(["git", "symbolic-ref", "HEAD"], at),
  commit: sh(["git", "rev-parse", "HEAD"], at),
  index: sh(["git", "ls-files", "--stage"], at),
  status: sh(["git", "status", "--porcelain=v1", "--untracked-files=all"], at),
  readme: await readFile(join(at, "README.md"), "utf8"),
})

/** the directory Claude Code keeps a working directory's conversations in */
export function projectName(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-")
  if (name.length <= 200) return name
  let hash = 0
  for (let at = 0; at < cwd.length; at++) hash = (Math.imul(hash, 31) + cwd.charCodeAt(at)) | 0
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`
}

/** a path as git prints it */
export const asGit = (path: string) => (WINDOWS ? path.replaceAll("\\", "/") : path)
/** a path as a JSON string has it, without the quotes */
export const inJson = (path: string) => JSON.stringify(path).slice(1, -1)
/** where the VM has a path of the repo: at the laptop's own, or in /work when that is a Windows one */
export const inVm = (path: string) => (WINDOWS ? path.replace(repo, "/work").replaceAll("\\", "/") : path)
export const transcriptPath = (cwd = repo, id = SESSION) => join(home, ".claude", "projects", projectName(cwd), `${id}.jsonl`)

/** a Claude Code conversation that ran in `cwd`, with one subagent's transcript beside it */
export async function conversation(options: { cwd?: string; id?: string; lines?: (object | string)[] } = {}): Promise<string> {
  const { cwd = repo, id = SESSION } = options
  const lines = options.lines ?? [
    { type: "user", sessionId: id, cwd, version: VERSION, message: { role: "user", content: "build the thing" } },
    { type: "assistant", sessionId: id, cwd, version: VERSION, message: { role: "assistant", model: MODEL, content: [{ type: "text", text: "on it" }] } },
  ]
  const file = transcriptPath(cwd, id)
  await write(file, "", `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`)
  await write(file.slice(0, -".jsonl".length), "subagents/agent-1.jsonl", `${JSON.stringify({ sessionId: id, cwd: join(cwd, "sub") })}\n`)
  return file
}

export const text = (path: string) => readFile(path, "utf8")
export const json = async (path: string): Promise<Json> => JSON.parse(await text(path))
export const sha256 = (data: string) => createHash("sha256").update(data).digest("hex")

const stateDir = () => join(home, ".local", "state", "kyora", "sessions")
export const statePath = (name: string, at = repo) => join(stateDir(), `${name}@${sha256(`kyora-repo:${asGit(at)}`).slice(0, 12)}.json`)
export const stateFiles = async () => (await readdir(stateDir()).catch(() => [] as string[])).sort()
export const uploadsPath = () => join(home, ".local", "state", "kyora", "credentials.json")

/** a session this laptop remembers, as `up` would have written it */
export function state(name: string, change: Json = {}): Json {
  return {
    version: 1,
    name,
    id: `ses_${name}`,
    url: vmd.url,
    repo: asGit(repo),
    agent: "claude",
    agentSession: SESSION,
    local: { id: SESSION, file: join(home, "t.jsonl"), extra: null, hash: "h" },
    remoteFiles: { file: ".claude/projects/x/t.jsonl", extra: null },
    map: { local: repo, remote: repo },
    mode: "same-path",
    base: "b",
    head: null,
    upstream: "main",
    sandbox: "sb_none",
    exec: null,
    driver: "cloud",
    createdAt: "2026-12-01T10:00:00.000Z",
    pulledAt: null,
    stoppedAt: null,
    ...change,
  }
}
export const saveState = (value: Json) => write(statePath(value.name, value.repo), "", `${JSON.stringify(value, null, 2)}\n`)

export const login = (refresh: string) => JSON.stringify({ claudeAiOauth: { accessToken: `sk-ant-oat01-${refresh}`, refreshToken: `sk-ant-ort01-${refresh}`, expiresAt: 1 } })
export const fingerprint = (secret: string) => sha256(`kyora-slot:${secret}`).slice(0, 24)
export const slotFile = (name: string, file: string, provider = "claude") => join(home, ".kyora", "switch", provider, name, file)

/** a kyora-switch slot */
export async function slot(name: string, refresh: string): Promise<void> {
  await write(slotFile(name, "slot.json"), "", JSON.stringify({ name, provider: "claude", identity: { account: `${name}@example.com` }, createdAt: 1, updatedAt: 1 }))
  await write(slotFile(name, "credentials.json"), "", login(refresh))
}

/** a login kyora cloud's broker may use: what a session needs to start */
export const linkLogin = (name = "work", change: Json = {}) =>
  cloud.credentials.set(`claude/${name}`, held({ provider: "claude", name, kind: "oauth", fingerprint: "f", identity: {}, version: 1, ...change }))

const held = (login: Json): Json => ({ cloudOwned: true, state: "ok", cooldownUntil: null, lastError: null, uploadedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", ...login })

// ── the VM ──────────────────────────────────────────────────────────────────

const vmBin = () => join(root, "vm-bin")
export const vmHome = (id: string) => join(vmd.work(id), ".home")
export const vmSession = (id: string, path = "") => join(vmd.sandboxes.get(id)!.root, "tmp", "kyora-session", path)

/** all of the host a VM finds: what the session's scripts and git need, and nothing that installs or signs in */
const HOST_TOOLS = "awk basename bash cat chmod cp curl cut date dirname env find git grep head id ln ls mkdir mktemp mv printf rm sed seq sh sleep sort tail tar touch tr uname wc xargs".split(" ")

/** what the VM's image has: those tools, an agent that finishes at once, and a sudo that lets the repo be mounted at the laptop's path */
async function vmPrograms(): Promise<void> {
  await mkdir(vmBin(), { recursive: true })
  for (const name of HOST_TOOLS) {
    const path = Bun.which(name)
    if (path && !WINDOWS) await symlink(path, join(vmBin(), name))
    // Git's bash brings the rest, but its tar takes the C: of a path for a host
    if (path && WINDOWS && name === "tar") await copyFile(path, join(vmBin(), "tar.exe"))
  }
  await agent("true")
  await program("sudo", "exit 0")
  for (const name of ["mountpoint", "npm", "codex"]) await program(name, "exit 1")
}

export const program = (name: string, script: string) => write(vmBin(), name, `#!/bin/bash\n${script}\n`, 0o755)

/** what the agent does in the VM, as a bash script; `$T` is its transcript, and `gate NAME` waits for the test to `open` it */
export const agent = (script: string, version = VERSION) =>
  program(
    "claude",
    `if [ "$1" = --version ]; then echo "${version} (Claude Code)"; exit 0; fi
T="$HOME/$KYORA_SESSION_FILE"
gate() { for _ in $(seq 900); do [ -d "${root}" ] || exit 1; [ -e "${root}/$1" ] && return; sleep 0.1; done; exit 1; }
${script}`,
  )
export const open = (gate: string) => write(root, gate, "")

/** whatever is sent runs for real, in the fake sandbox's directories instead of /work and /tmp, with only the VM's programs on its PATH */
function guest(sandbox: { id: string; root: string; work: string }, body: ExecBody): ExecBody {
  execs.push(structuredClone(body))
  if (body.cmd[3] === "kyora-session-setup") roots.set(sandbox.id, body.cmd[4]!)
  const cwd = body.env?.KYORA_SESSION_CWD
  const at = cwd === undefined ? undefined : [roots.get(sandbox.id) ?? repo, "/work"].map((top) => (cwd === top || cwd.startsWith(`${top}/`) ? sandbox.work + cwd.slice(top.length) : null)).find(Boolean)
  if (WINDOWS && body.cmd[1] === "-c") {
    // a script this long does not reach Git's bash whole as an argument
    const script = join(sandbox.root, `${body.cmd[3]}.sh`)
    writeFileSync(script, body.cmd[2]!)
    body = { ...body, cmd: ["bash", script, ...body.cmd.slice(4)] }
  }
  return {
    ...body,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...body.env,
      PATH: WINDOWS ? [vmBin(), "C:\\Program Files\\Git\\usr\\bin", dirname(Bun.which("git")!)].join(";") : vmBin(),
      HOME: join(sandbox.work, ".home"),
      KYORA_SESSION_DIR: join(sandbox.root, "tmp", "kyora-session"),
      KYORA_SESSION_WORK: sandbox.work,
      KYORA_SESSION_TICK_S: "0.2",
      ...(at ? { KYORA_SESSION_CWD: at } : {}),
    },
  }
}

export const supervisor = () => execs.find((body) => body.cmd[3] === "kyora-session")!
export const setup = () => execs.find((body) => body.cmd[3] === "kyora-session-setup")!

/** the supervisor's state file, once it says `line` */
export async function vmSays(id: string, line: string): Promise<string> {
  let last = ""
  const path = vmSession(id, "status/state")
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    last = await readFile(path, "utf8").catch(() => "")
    if (last.split("\n").includes(line)) return last
    await Bun.sleep(50)
  }
  throw new Error(`the supervisor never said ${line}:\n${last}`)
}

/** an export as a supervisor lays it out in a sandbox, with `files` in it, and the status naming it */
export async function fakeExport(id: string, generation: number, status: string, files: Record<string, string> = {}): Promise<void> {
  const said = `${status}export=${generation}\n`
  const all = Object.entries({ ...files, state: said })
  for (const [path, contents] of [...all, ["manifest", all.map(([path, contents]) => `${Buffer.byteLength(contents)} ${path}\n`).join("")]] as [string, string][]) await write(vmSession(id, `export.${generation}`), path, contents)
  await write(vmSession(id, "status"), "state", said)
}

/** a sandbox nobody set up, for a session whose supervisor the test plays itself */
export async function bareSandbox(): Promise<string> {
  const auth = env()
  const response = await fetch(`${vmd.url}/v1/sandboxes`, { method: "POST", headers: { authorization: `Bearer ${auth.KYORA_TOKEN ?? auth.KYORA_VMS_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ network: "registries" }) })
  return ((await response.json()) as { id: string }).id
}

// ── kyora cloud ─────────────────────────────────────────────────────────────

export const callsTo = (route: string) => cloud.calls.filter((call) => call.route === route)

async function sessionRoutes(request: Request, url: URL): Promise<Response | null> {
  const path = url.pathname
  if (!path.startsWith("/v1/sessions") && !path.startsWith("/v1/credentials")) return null
  const missing = () => Response.json({ error: "not_found", message: `no ${path}` }, { status: 404 })
  const report = /^\/v1\/sessions\/([^/]+)\/checkpoint$/.exec(path)
  if (report && request.method === "PUT") {
    const session = cloud.sessions.get(report[1]!)
    if (!session) return missing()
    cloud.checkpoints.set(session.id, new Uint8Array(await request.arrayBuffer()))
    session.lastCheckpoint = { commit: url.searchParams.get("commit"), at: new Date().toISOString(), stored: true }
    return new Response(null, { status: 204 })
  }
  const body = request.method === "GET" || request.method === "DELETE" ? null : ((await request.json().catch(() => null)) as Json | null)
  cloud.calls.push({ route: `${request.method} ${path}`, body })
  if (path.startsWith("/v1/credentials")) return credentialRoutes(request, path, body) ?? missing()

  if (path === "/v1/sessions" && request.method === "POST") {
    const id = `ses_${body!.name}`
    const session = { ...body, id, sandboxId: null, execId: null, driver: "cloud", state: "starting", slot: "claude/work", lastCheckpoint: null, children: [], maxChildren: 4, createdAt: new Date().toISOString(), endedAt: null }
    cloud.sessions.set(id, session)
    vmd.tokens.add(SESSION_TOKEN)
    return Response.json({ session, token: SESSION_TOKEN, broker: { anthropic: `${url.origin}/v1/broker/anthropic` }, api: `${url.origin}/v1/sessions/${id}`, limits: { maxTtlSeconds: cloud.maxTtlSeconds, maxChildren: 4 } }, { status: 201 })
  }
  const match = /^\/v1\/sessions\/([^/]+)(\/end|\/checkpoint)?$/.exec(path)
  const session = match && cloud.sessions.get(match[1]!)
  if (!match || !session) return missing()
  const action = `${request.method} ${match[2] ?? ""}`
  if (action === "GET /checkpoint") {
    const kept = cloud.checkpoints.get(session.id)
    return kept ? new Response(kept as BodyInit, { headers: { "content-type": "application/x-tar" } }) : missing()
  }
  if (action === "POST /end") {
    const destroyed = body!.destroy && vmd.sandboxes.has(session.sandboxId) ? [session.sandboxId as string] : []
    for (const id of destroyed) await fetch(`${vmd.url}/v1/sandboxes/${id}`, { method: "DELETE", headers: { authorization: request.headers.get("authorization")! } })
    Object.assign(session, { state: "ended", driver: "local", endedAt: new Date().toISOString() })
    return Response.json({ session, destroyed })
  }
  if (action === "PATCH ") Object.assign(session, body)
  return action === "PATCH " || action === "GET " ? Response.json(session) : notAllowed(request)
}

const notAllowed = (request: Request) => Response.json({ error: "method_not_allowed", message: `${request.method} ${request.url}` }, { status: 405 })

function credentialRoutes(request: Request, path: string, body: Json | null): Response | null {
  if (path === "/v1/credentials" && request.method === "GET") return Response.json({ credentials: [...cloud.credentials.values()].map(({ credential: _secret, ...view }) => view) })
  const match = /^\/v1\/credentials\/([^/]+\/[^/]+?)(\/return)?$/.exec(path)
  if (!match) return null
  const key = match[1]!
  const now = cloud.credentials.get(key)
  const action = `${request.method} ${match[2] ?? ""}`
  if (action === "PUT ") {
    if (cloud.refuse(key)) return Response.json({ error: "credential_owned", message: `kyora cloud's broker owns ${key}` }, { status: 409 })
    const [provider, name] = key.split("/")
    const stored = held({ provider, name, kind: body!.kind, fingerprint: body!.fingerprint, identity: body!.identity, version: (now?.version ?? 0) + 1, credential: body!.credential })
    cloud.credentials.set(key, stored)
    const { credential: _secret, ...view } = stored
    return Response.json(view)
  }
  if (!now) return null
  if (action === "DELETE ") {
    cloud.credentials.delete(key)
    return new Response(null, { status: 204 })
  }
  if (action !== "POST /return") return notAllowed(request)
  now.cloudOwned = false
  const { credential: _secret, ...view } = now
  return Response.json({ credential: view, value: cloud.returned(key) })
}
