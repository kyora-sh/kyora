/** Published entry point under Bun and Node ESM: no CLI startup, credential reads or output listeners. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, mkdir, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import type { EgressChange as SharedChange, EgressPolicy as SharedPolicy } from "@kyora-sh/hostnames"
import { LAUNCHER } from "../scripts/launcher"
import type { DesktopQuality as SharedDesktopQuality, QualityState as SharedQualityState } from "../../shared/desktop-quality"
import type { DesktopQuality, EgressChange, EgressPolicy, QualityState } from "./library"
import { tempDir } from "./testing/fixtures"

setDefaultTimeout(60_000)
const cwd = join(import.meta.dir, "..")
/** a project that installed the package: node_modules/kyora is this package, as a link */
let consumer: string

async function run(cmd: string[], at = cwd) {
  const child = Bun.spawn(cmd, { cwd: at, env: { PATH: process.env.PATH!, HOME: process.env.HOME! }, stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(child.stdout).text()
  const stderr = await new Response(child.stderr).text()
  return { code: await child.exited, stdout, stderr }
}

beforeAll(async () => {
  const build = await run([process.execPath, "--no-env-file", "run", "build"])
  expect(build.code, build.stderr).toBe(0)
  consumer = await tempDir("library")
  await mkdir(join(consumer, "node_modules"), { recursive: true })
  await symlink(cwd, join(consumer, "node_modules", "kyora"))
  await Bun.write(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }))
})
afterAll(() => rm(consumer, { recursive: true, force: true }))

for (const adapter of ["./runtime.ts", "../../../switch/cli/src/runtime.ts"]) {
  test(`early stdin closure preserves the child exit status in ${adapter}`, async () => {
    const build = await Bun.build({ entrypoints: [join(import.meta.dir, adapter)], target: "node" })
    expect(build.success).toBe(true)
    await Bun.write(join(consumer, "runtime.mjs"), build.outputs[0]!)
    const script = `
      import { run } from "./runtime.mjs"
      const result = await run([process.execPath, "-e", "process.exit(7)"], { stdin: "x".repeat(4 * 1024 * 1024) })
      if (result.code !== 7) throw new Error(JSON.stringify(result))
    `
    const child = await run(["node", "--input-type=module", "-e", script], consumer)
    expect(child.code, child.stderr).toBe(0)
  })
}

/** the copies of the egress types the library declares keep the shape of the shared ones (check-types fails otherwise) */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const egressShapes: [Same<EgressPolicy, SharedPolicy>, Same<EgressChange, SharedChange>] = [true, true]
const desktopQualityShapes: [Same<DesktopQuality, SharedDesktopQuality>, Same<QualityState, SharedQualityState>] = [true, true]

for (const runtime of ["bun", "node"]) test(`library import and share requests work under ${runtime} ESM`, async () => {
  const script = `
    import assert from "node:assert/strict"
    const before = [process.stdout.listenerCount("error"), process.stderr.listenerCount("error")]
    const { VmsClient, ApiError } = await import("kyora")
    assert.deepEqual([process.stdout.listenerCount("error"), process.stderr.listenerCount("error")], before)
    assert.equal(typeof ApiError, "function")
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method, body: init.body && JSON.parse(init.body), auth: init.headers.authorization })
      return Response.json(init.method === "GET" ? { shares: [] } : init.method === "DELETE" ? { ok: true } : new URL(url).pathname.endsWith("/shares") ? { id: "share_abcdefghijklmnop", stream: "screen", session: null } : { id: "sb_abcdefghijklmnop", shareable: false })
    }
    const client = new VmsClient({ url: "https://cloud.kyora.sh", key: "kyora_fake" })
    const sandbox = await client.create({ name: "private-run", shareable: false })
    assert.equal(sandbox.shareable, false)
    await client.createShare(sandbox.id, { stream: "screen", ttlSeconds: 60 })
    assert.deepEqual(await client.listShares(sandbox.id), { shares: [] })
    await client.revokeShare(sandbox.id, "share_abcdefghijklmnop")
    assert.deepEqual(calls.map(c => c.method), ["POST", "POST", "GET", "DELETE"])
    assert.equal(calls[0].body.shareable, false)
    assert.deepEqual(calls[1].body, { stream: "screen", ttlSeconds: 60 })
    assert.equal(calls[3].path, "/v1/sandboxes/sb_abcdefghijklmnop/shares/share_abcdefghijklmnop")
    assert.ok(calls.every(c => c.auth === "Bearer kyora_fake"))
  `
  const result = await run(runtime === "node" ? ["node", "--input-type=module", "--eval", script] : [process.execPath, "--no-env-file", "--eval", script], consumer)
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout).toBe("")
  expect(result.stderr).toBe("")
})

test("the declarations stand alone: no Bun types, no unpublished workspace packages", async () => {
  expect(egressShapes).toEqual([true, true])
  expect(desktopQualityShapes).toEqual([true, true])
  await Bun.write(join(consumer, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, module: "NodeNext", moduleResolution: "NodeNext", target: "ES2022", lib: ["es2022", "DOM", "DOM.Iterable"], types: [], noEmit: true, skipLibCheck: false },
    include: ["main.ts"],
  }))
  await Bun.write(join(consumer, "main.ts"), `
    import { VmsClient, type ClientConfig, type CreateSpec, type EgressPolicy, type Share } from "kyora"
    const config: ClientConfig = { url: "https://cloud.kyora.sh", key: "kyora_fake" }
    const client = new VmsClient(config)
    const spec: CreateSpec = { shareable: false, image: "desktop" }
    export async function main(): Promise<[boolean | undefined, Share, Share[], EgressPolicy]> {
      const sandbox = await client.create(spec)
      const share = await client.createShare(sandbox.id, { stream: "tty", session: "agent", ttlSeconds: 60 })
      await client.revokeShare(sandbox.id, share.id)
      return [sandbox.shareable, share, (await client.listShares(sandbox.id)).shares, await client.network(sandbox.id, { egressAllow: [] })]
    }
  `)
  const checked = await run([join(cwd, "node_modules", ".bin", "tsc"), "-p", "."], consumer)
  expect(checked.code, checked.stdout + checked.stderr).toBe(0)
})

const NODE = Bun.which("node")

/**
 * A PATH holding only `runtimes`, each a wrapper that notes its name in `ran` before it runs the real one;
 * `bunVersion` is what the wrapped Bun says it is.
 */
async function onlyOnPath(runtimes: Record<string, string>, bunVersion?: string): Promise<{ path: string; ran: string }> {
  const dir = await tempDir("launcher-path")
  const ran = join(dir, "ran")
  for (const [name, real] of Object.entries(runtimes)) {
    const version = name === "bun" && bunVersion ? `[ "$1" = --version ] && { echo ${bunVersion}; exit 0; }\n` : ""
    await Bun.write(join(dir, name), `#!/bin/sh\n${version}[ "$1" = --version ] || echo ${name} >> '${ran}'\nexec '${real}' "$@"\n`)
    await chmod(join(dir, name), 0o755)
  }
  return { path: dir, ran }
}

test("both bins start with the launcher and run under Bun and Node alike", async () => {
  for (const bin of ["index.js", "kyora.js"]) {
    const path = join(cwd, "dist", bin)
    expect((await Bun.file(path).text()).startsWith(`${LAUNCHER}\n`)).toBe(true)
    const runtimes: string[][] = [[process.execPath, "--no-env-file", path], ...(NODE ? [[NODE, path]] : [])]
    const outputs = new Set<string>()
    for (const cmd of runtimes) {
      const result = await run([...cmd, "--help"])
      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).toContain(bin === "index.js" ? "kyora vms: run commands in disposable VMs" : "kyora vms …")
      outputs.add(result.stdout)
    }
    expect(outputs.size).toBe(1)
  }
})

// kyora runs inside the repositories it uploads, untrusted ones included. Bun reads a .env and a bunfig.toml
// (whose `preload` runs code first) from the working directory unless told not to: running kyora in a
// repository must never run that repository's code here, under whichever runtime the launcher picks.
const cases: Array<[string, Record<string, string>, string, string?]> = [
  ["Bun when it is the only runtime", { bun: process.execPath }, "bun"],
  ["an older Bun when it is the only runtime", { bun: process.execPath }, "bun", "1.3.2"],
  ...(NODE ? [
    ["Bun when Node is there too", { bun: process.execPath, node: NODE }, "bun"],
    ["Node when there is no Bun", { node: NODE }, "node"],
    ["Node over a Bun that reads .env despite --no-env-file", { bun: process.execPath, node: NODE }, "node", "1.3.2"],
    ["Bun 1.3.3 over Node", { bun: process.execPath, node: NODE }, "bun", "1.3.3"],
  ] as Array<[string, Record<string, string>, string, string?]> : []),
]
for (const [what, runtimes, expected, bunVersion] of cases) test(`the launcher runs ${what}, and nothing from the working directory`, async () => {
  const { path, ran } = await onlyOnPath(runtimes, bunVersion)
  const repo = await tempDir("launcher-repo")
  await Bun.write(join(repo, ".env"), "KYORA_VMS_URL=http://127.0.0.1:9/planted\n")
  await Bun.write(join(repo, "bunfig.toml"), 'preload = ["./planted.ts"]\n')
  await Bun.write(join(repo, "planted.ts"), 'console.log("PLANTED CODE RAN")\n')
  const child = Bun.spawn([join(cwd, "dist", "kyora.js"), "vms", "health"], { cwd: repo, env: { PATH: path, HOME: repo, KYORA_VMS_KEY: "kyora_fake" }, stdout: "pipe", stderr: "pipe" })
  const out = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text())
  await child.exited
  expect(out).not.toContain("PLANTED CODE RAN")
  expect(out).not.toContain("127.0.0.1:9")
  expect((await Bun.file(ran).text()).trim()).toBe(expected)
})

test("the launcher checks each runtime against the requested command", async () => {
  for (const [command, bun, node, expected] of [
    ["--help", "1.3.2", "v20.19.0", "bun"],
    ["--help", "1.2.18", "v22.14.0", "none"],
    ["run", "1.3.13", "v22.15.0", "node"],
    ["tui", "1.3.14", "v22.15.0", "bun"],
  ] as const) {
    const dir = await tempDir("launcher-versions")
    for (const [name, version] of [["bun", bun], ["node", node]] as const) {
      const file = join(dir, name)
      await Bun.write(file, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; else echo ${name}; fi\n`)
      await chmod(file, 0o755)
    }
    const child = Bun.spawn([join(cwd, "dist", "kyora.js"), command], { env: { PATH: dir }, stdout: "pipe", stderr: "ignore" })
    expect(await child.exited).toBe(expected === "none" ? 127 : 0)
    expect((await new Response(child.stdout).text()).trim()).toBe(expected === "none" ? "" : expected)
  }
})

test("the launcher says what it needs when neither runtime is on PATH", async () => {
  const { path } = await onlyOnPath({})
  const child = Bun.spawn([join(cwd, "dist", "kyora.js"), "--version"], { env: { PATH: path }, stdout: "pipe", stderr: "pipe" })
  expect(await child.exited).toBe(127)
  expect(await new Response(child.stderr).text()).toContain("needs Bun 1.2.19 or later, or Node.js 22.15 or later")
})
