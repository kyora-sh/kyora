import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { copyFile, cp, mkdir, mkdtemp, readdir, symlink } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { certificates, door, proxy, serving } from "./fronts.js"
import { called, cleared, install, prepare, run, surroundings } from "./programs.js"
import { handovers } from "./handover.mjs"
import { rows } from "./rule.mjs"

const runtimes = (process.env.KYORA_TEST_RUNTIMES ?? "node,bun").split(",")
/** a folder with what libraries/package.json names; CI has it on Linux, and there no row may be left out */
const libraries = process.env.KYORA_TEST_LIBRARIES
const AT_ONCE = Number(process.env.KYORA_TEST_AT_ONCE ?? 8)

interface How {
  on?: RegExp
  addon?: string[]
  otherwise?: string
  orders?: string[]
  libraries?: boolean
  flags?: string[]
  only?: string[]
  env?: Record<string, string>
  /** a folder without this version's addon */
  bare?: "none" | "other"
  secure?: boolean
  tries?: number | "maybe"
  host?: boolean
  localhost?: boolean
  forget?: boolean
  delay?: number
  program?: string
  project?: boolean
}

const table = Object.entries(rows as unknown as Record<string, [unknown, How]>)
let folder: string
const bare = { none: "", other: "" }
let project: string
let tls: Awaited<ReturnType<typeof certificates>>
let away: Awaited<ReturnType<typeof proxy>>
let plain: Awaited<ReturnType<typeof serving>>
let secure: Awaited<ReturnType<typeof serving>>

beforeAll(async () => {
  folder = await prepare()
  for (const kind of ["none", "other"] as const) {
    bare[kind] = await mkdtemp(join(tmpdir(), "kyora-bare-"))
    for (const name of ["pure.mjs", "native.mjs"]) await copyFile(join(folder, name), join(bare[kind], name))
  }
  await install(bare.other, "0.0.1")
  project = await mkdtemp(join(tmpdir(), "kyora-project-"))
  await cp(folder, project, { recursive: true })
  if (libraries) {
    await copyFile(join(libraries, "package.json"), join(project, "package.json"))
    const from = join(libraries, "node_modules")
    for (const name of await readdir(from)) await symlink(join(from, name), join(project, "node_modules", name), "junction")
  }
  await Bun.write(join(folder, "openssl.cnf"), "nodejs_conf = conf\n[conf]\nssl_conf = ssl\n[ssl]\nsystem_default = own\n[own]\nGroups = P-256\n")
  ;[tls, away] = await Promise.all([certificates(folder), proxy()])
  ;[plain, secure] = await Promise.all([serving(answer), serving(answer, tls)])
})
afterAll(async () => {
  for (const one of [away, plain, secure]) one?.close()
  await Promise.all([folder, bare.none, bare.other, project].map(cleared))
})

/** what each program asked for, by the first part of its paths */
const asked = new Map<string, string[]>()

const answer: Parameters<typeof serving>[0] = async (request, response) => {
  const [, way = "", ...rest] = request.url!.split("/")
  const path = rest.join("/")
  const json = (status: number, body: unknown, headers = {}) => response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body))
  const from = request.headers["accept-encoding"] === "gzip" ? "addon" : "fetch"
  if (way === "v1") return path === "me" ? undefined : json(200, { from })
  // msw 3 doesn't see a request on a connection that was there before it
  if (way === "closing") return path === "v1/me" ? undefined : json(200, { from }, { connection: "close" })
  if (way === "breaking") return request.socket.destroy()
  if (way === "silent") return
  let size = 0
  let sum = 0
  for await (const chunk of request) for (const byte of ((size += chunk.length), chunk)) sum = (sum * 31 + byte) >>> 0
  const all = asked.get(way) ?? []
  asked.set(way, all)
  all.push(`${request.method} ${path} ${size} ${request.headers["idempotency-key"] === "mine" ? "mine" : ""}${sum}`)
  if (path.endsWith("/exec")) {
    const line = (frame: object) => `${JSON.stringify(frame)}\n`
    return response.end(line({ type: "started", id: "e1", resumable: true }) + line({ type: "stdout", b64: btoa("one") }) + line({ type: "stderr", b64: btoa("two") }) + line({ type: "exit", code: 0, signal: null, durationMs: 5 }))
  }
  if (path === "v1/sandboxes") return json(202, { status: "queued", ticket: "q1", position: 1 }, { "idempotent-replayed": "false" })
  if (path.startsWith("v1/queue/")) return json(200, { id: "sb", status: "running" })
  if (path.endsWith("/uploads")) return json(201, { uploadId: "u1", partSize: 32 << 20, maxPartBytes: 32 << 20 })
  if (path.includes("/parts/")) return json(200, { n: Number(path.split("/").at(-1)), etag: `e${path.split("/").at(-1)}` })
  if (request.method === "DELETE") return json(404, { error: "not_found" })
  if (path.startsWith("v1/regions")) return json(503, { error: "node_offline" })
  if (path.includes("/files") && request.method === "GET") return response.end(Buffer.alloc(200_000, 7))
  if (path !== "v1/me") return json(200, { ok: true })
}

const version = (runtime: string) => {
  const name = called(runtime)
  const { stdout } = Bun.spawnSync([runtime, "--version"])
  return name.startsWith("node") ? `node${/v(\d+)/.exec(stdout.toString())![1]}` : name
}

/** runs a program and tells what it said, and how many connections there were */
async function one(runtime: string, engine: string, order: string, name: string, how: How) {
  const server = await door(how.secure ? secure : plain, how.delay)
  const given = (value: string) => ({ CA: tls.ca, PROXY: away.url, CONF: join(folder, "openssl.cnf") })[value] ?? value
  const flags = (how.flags ?? []).map(given)
  const which = version(runtime)
  const start = which.startsWith("node") ? flags : which.startsWith("deno") ? ["run", "--no-prompt", ...(how.only ?? ["-A"]), ...flags] : ["run"]
  const env: Record<string, string> = {
    ...surroundings(), NO_COLOR: "1",
    BASE: server.url(how.host ? "kyora.test" : how.localhost ? "localhost" : undefined), LIBRARIES: libraries ?? "", CA: tls.ca, PROXY: away.url,
    ...Object.fromEntries(Object.entries(how.env ?? {}).map(([key, value]) => [key, given(value)])), ...(how.forget ? { FORGET: "1" } : {}),
  }
  const child = Bun.spawn([runtime, ...start, how.program ?? "rule.mjs", engine, order, name, ...(how.bare ? [bare[how.bare]] : [])], { cwd: how.project ? project : folder, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => child.kill("SIGKILL"), 25_000)
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  clearTimeout(timer)
  server.close()
  const { connections } = server.counted
  try {
    const said = JSON.parse(stdout) as { last?: string; seen: boolean; first?: string; took?: number }
    return { ...said, last: String(said.last), connections }
  } catch {
    return { last: `no answer: ${stdout}${stderr}`.slice(0, 600), seen: false, took: undefined, connections }
  }
}

type Seen = Awaited<ReturnType<typeof one>>

/** what is wrong with the native side of a row */
function wrong(order: string, how: How, pure: Seen, native: Seen): string | undefined {
  if (order === "used" && !how.secure && !how.host && native.first !== "addon") return "the first call went without the addon"
  if (how.addon?.includes(order)) return native.last === "addon" && pure.last === "fetch" ? undefined : "the addon was not used"
  if (how.otherwise) return native.last === how.otherwise && pure.last === "fetch" ? undefined : "something else than what is known"
  if (native.last !== pure.last || native.seen !== pure.seen) return "another answer"
  if (pure.last.startsWith("no answer")) return "the program failed"
  const more = native.connections - pure.connections
  if (how.secure && how.tries !== "maybe" && more !== (how.tries ?? 0)) return `${more} more connections`
}

describe.each(runtimes)("%s", (runtime) => {
  const which = version(runtime)
  if (which.startsWith("bun")) {
    test("stays with its own fetch", async () => {
      expect((await one(runtime, "native", "before", "nothing", {})).last).toBe("fetch")
    })
    return
  }

  test("whatever is in front of fetch still is", async () => {
    if (process.env.CI && process.platform === "linux") expect(libraries).toBeString()
    const fitting = table.filter(([, [, how]]) => (!how.on || how.on.test(which)) && (!how.libraries || libraries))
    const jobs = fitting.flatMap(([name, [setup, how]]) => (how.orders ?? (setup ? ["before", "new", "used"] : ["before"])).map((order) => ({ name, order, how })))
    const all: { what?: string }[] = []
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        const { name, order, how } = job
        const [pure, native] = await Promise.all([one(runtime, "pure", order, name, how), one(runtime, "native", order, name, how)])
        all.push({ name, order, pure, native, what: wrong(order, how, pure, native) } as object)
      }
    }))
    if (process.env.KYORA_TEST_SHOW) await Bun.write(process.env.KYORA_TEST_SHOW, JSON.stringify(all))
    expect(all.filter(({ what }) => what)).toEqual([])
  }, 280_000)

  /** the runtime trusts the server, the crate doesn't, and nothing tells of it before the first call */
  const unforeseen: How = which.startsWith("deno") ? { flags: ["--cert", "CA"] } : { env: { NODE_EXTRA_CA_CERTS: "CA" }, forget: true }
  const seesIt = !which.startsWith("deno") && which !== "node20"

  test.concurrent.each(Object.keys(handovers))("a call that a certificate stops goes on as if nothing had been: %s", async (name) => {
    const delay = (handovers as unknown as Record<string, { delay?: number }>)[name]!.delay
    const both = async () => {
      const [pure, native] = await Promise.all(["pure", "native"].map(async (engine) => {
        const way = `${which}-${engine}-${name.replaceAll(" ", "-")}`
        const { connections, last, took = 0 } = await one(runtime, engine, way, name, { ...unforeseen, secure: true, program: "handover.mjs", delay })
        return { last, connections, asked: asked.get(way), took }
      }))
      expect(pure!.last).not.toStartWith("no answer")
      expect(native!.last).toBe(pure!.last)
      return [pure, native]
    }
    let [pure, native] = await both()
    // a second share of the time would take a second connection's delay longer, and that every time
    const longer = () => delay !== undefined && native!.took - pure!.took >= delay * 0.7
    for (let more = 2; more > 0 && longer(); more--) [pure, native] = await both()
    if (delay) expect(longer()).toBe(false)
    else expect(native!.asked).toEqual(pure!.asked)
    // the crate has knocked once, in the first call
    if (name === "two calls") expect(native!.connections - pure!.connections).toBe(seesIt ? 0 : 1)
  }, 40_000)

  test("a call goes to fetch for another certificate only while nothing of it can have been sent", async () => {
    const other = await serving(answer, await certificates(join(folder, `other-${which}`)))
    const old = await serving(answer, { ...tls, ciphers: "AES128-SHA", maxVersion: "TLSv1.2" })
    const gone = createServer((socket) => socket.once("data", () => socket.destroy()))
    await new Promise<void>((ready) => gone.listen(0, "127.0.0.1", ready))
    const ports = [other.port, old.port, (gone.address() as AddressInfo).port].map(String)
    const { stdout, stderr } = await run(runtime, folder, ["changing.mjs", String(secure.port), tls.ca, ...ports], {}, 20_000)
    for (const one of [other, old, gone]) one.close()
    // what was sent and lost asks again twice, and so does a handshake that breaks off
    expect({ stdout, stderr }).toEqual({ stdout: "200 1,fallback 1,200 1,network_error 3,fallback 1,network_error 3,started once\n", stderr: "" })
  }, 30_000)

  /** the permissions the program was asked for, with a terminal in front of somebody who answers `reply` */
  const prompts = async (engine: string, permissions: string[], reply: string) => {
    const server = await door(plain)
    const command = [runtime, "run", ...permissions, "asking.mjs", engine, server.url()].join(" ")
    const child = Bun.spawn(["script", "-qec", command, "/dev/null"], { cwd: folder, env: { ...surroundings(), TERM: "dumb" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000)
    let said = ""
    let answered = 0
    const output = child.stdout.getReader()
    for (let read = await output.read(); !read.done; read = await output.read()) {
      said += Bun.stripANSI(new TextDecoder().decode(read.value))
      const open = [...said.matchAll(/Allow\? \[[^\]]*\][^>]*>/g)].length
      if (open <= answered) continue
      answered = open
      // what is typed when a prompt has just come is thrown away
      await Bun.sleep(200)
      child.stdin.write(`${reply}\n`)
      child.stdin.flush()
    }
    clearTimeout(timer)
    server.close()
    return { asked: [...said.matchAll(/requests (\w+) access(?: to "([^"]*)")?/g)].map(([, kind, what]) => `${kind} ${kind === "net" ? "" : what ?? ""}`), said, end: /END .*/.exec(said)?.[0].trim() }
  }
  const SETTINGS = "HTTP_PROXY,http_proxy,HTTPS_PROXY,https_proxy,ALL_PROXY,all_proxy,NODE_EXTRA_CA_CERTS,DENO_CERT,DENO_TLS_CA_STORE,DENO_PERMISSION_BROKER_PATH,DENO_AUDIT_PERMISSIONS,OTEL_DENO,OTEL_DENO_TRACING"
  const each = ["env", "ffi", "net", "read", "sys"].map((name) => `--allow-${name}`)

  test.if(which.startsWith("deno") && process.platform === "linux")("nobody is asked for a permission that the TypeScript code doesn't need", async () => {
    const sets = [[], ...each.map((one) => [one]), ...each.map((one) => each.filter((other) => other !== one)), ["--allow-ffi", "--allow-read", "--allow-net"], ["--allow-ffi", "--allow-read", "--allow-net", "--allow-env=KYORA_TOKEN"], ["--allow-ffi", "--allow-read", "--allow-net", `--allow-env=${SETTINGS}`]]
    const jobs = sets.flatMap((permissions) => ["y", "n"].map((reply) => ({ permissions, reply })))
    const wrong: unknown[] = []
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        const [pure, native] = await Promise.all(["pure", "native"].map((engine) => prompts(engine, job.permissions, job.reply)))
        const same = pure!.asked.join() === native!.asked.join() && pure!.end === native!.end
        if (!same || (job.permissions.length === 0 && pure!.asked.length === 0) || (!pure!.end && job.reply === "y")) wrong.push({ ...job, pure: { ...pure, said: pure!.said.slice(-500) }, native: { ...native, said: native!.said.slice(-500) } })
      }
    }))
    expect(wrong).toEqual([])
  }, 120_000)

  /** Node's oldest version is too old for this vitest and msw 3 */
  const runners = which.startsWith("deno") ? [] : which === "node20" ? ["jest"] : ["jest", "vitest"]
  test.concurrent.each(libraries ? runners : [])("what somebody's tests put in front of fetch still is: %s", async (runner) => {
    const notes = await Promise.all(["pure", "native"].map(async (engine) => {
      const project = join(folder, `${which}-${runner}-${engine}`)
      const out = join(project, "notes")
      await mkdir(project)
      await symlink(join(libraries!, "node_modules"), join(project, "node_modules"), "junction")
      await Bun.write(join(project, "package.json"), JSON.stringify({ type: "module", jest: { testMatch: ["**/*.test.mjs"], transform: {} } }))
      await copyFile(join(folder, "runner.mjs"), join(project, "runner.test.mjs"))
      const program = runner === "jest" ? ["--experimental-vm-modules", "node_modules/jest/bin/jest.js", "--no-cache"] : ["node_modules/vitest/vitest.mjs", "run", "--globals"]
      const env = { ...surroundings(), HOME: folder, NO_COLOR: "1", BASE: `http://127.0.0.1:${plain.port}/closing`, ENGINE: engine, RUNNER: runner, OUT: out, MSW: which === "node20" ? "msw2" : "msw2,msw3" }
      const child = Bun.spawn([runtime, ...program], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000)
      const said = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      clearTimeout(timer)
      if (child.exitCode !== 0) throw new Error(said.join("\n"))
      return Object.fromEntries((await Bun.file(out).text()).trim().split("\n").map((line) => line.split(": ")))
    }))
    const [pure, native] = notes
    if (process.env.KYORA_TEST_SHOW) console.log(which, runner, JSON.stringify({ pure, native }))
    expect(pure).toMatchObject({ "a stub": "a double", "a spy": "a double", "fake timers after": "timeout", "fake timers before": "timeout", msw2: "a double", ...(which === "node20" ? {} : { msw3: "a double" }) })
    expect(Object.fromEntries(Object.entries(native!).map(([what, who]) => [what, who === "addon" ? "fetch" : who]))).toEqual(pure!)
  }, 70_000)
})
