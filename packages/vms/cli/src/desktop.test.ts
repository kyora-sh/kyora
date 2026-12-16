import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test"
import type { Server } from "bun"
import { existsSync, readFileSync } from "node:fs"
import { chmod, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { completion } from "./completion"
import { VmsClient, type DesktopLink } from "./library"
import { baseEnv, cli, platformEnv, spawnCli, tempDir, waitFor } from "./testing/fixtures"

setDefaultTimeout(30_000)

let root: string
let server: Server<unknown>
const calls: Array<{ method: string; path: string; body: unknown }> = []
let refusal: { status: number; error: string; message: string; retryable?: boolean } | null = null
let refusals: number | null = null
let signIn = true
let hold = false
let ended: string | null = null
const id = "sb_abcdef_abcdefghijklmnop"
const created = { id, name: "desk", status: "running", network: "none", image: "desktop", vcpus: 4, memoryMb: 8192, diskGb: 30, createdAt: "2026-12-13T00:00:00.000Z", expiresAt: null }
const link = { url: "https://quiet-river-1a2b.kyora.run", loginUrl: "https://quiet-river-1a2b.kyora.run/_kyora/login#ticket-t1" }

beforeEach(async () => {
  root = await tempDir("desktop")
  calls.length = 0
  refusal = null
  refusals = null
  signIn = true
  hold = false
  ended = null
  created.name = "desk"
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    const body = request.method === "POST" ? await request.json() : null
    calls.push({ method: request.method, path, body })
    if (path.endsWith("/resolve")) return Response.json({ id })
    if (path === "/v1/sandboxes" && request.method === "POST") return Response.json(created, { status: 201 })
    if (path === "/v1/sandboxes") return Response.json({ sandboxes: [{ id, name: "desk" }] })
    if (path !== `/v1/sandboxes/${id}/desktop`) return ended ? Response.json({ error: "not_found", message: `sandbox ${id} has ended`, ended }, { status: 404 }) : Response.json({ id, name: "desk" })
    if (hold) await new Promise(() => {})
    if (refusal && (refusals === null || refusals-- > 0)) return Response.json({ error: refusal.error, message: refusal.message, ...(refusal.retryable === undefined ? {} : { retryable: refusal.retryable }) }, { status: refusal.status })
    if (request.method === "DELETE") return new Response(null, { status: 204 })
    return Response.json(signIn ? link : { url: link.url }, { status: 201 })
  } })
})

afterEach(async () => {
  server.stop(true)
  await rm(root, { recursive: true, force: true })
})

const run = (args: string[], extra: Record<string, string | undefined> = {}) => cli(args, { cwd: root, env: baseEnv(server.url.toString(), { HOME: root, ...extra }) })
const desktopCalls = () => calls.filter((call) => call.path === `/v1/sandboxes/${id}/desktop`)

// fake browser script that records the url it was asked to open
async function browser(): Promise<{ command: string; opened: () => string | null }> {
  const file = join(root, "opened.txt")
  const command = join(root, "browser.sh")
  await writeFile(command, `#!/bin/sh\nprintf '%s' "$1" > '${file}'\n`)
  await chmod(command, 0o755)
  return { command, opened: () => (existsSync(file) ? readFileSync(file, "utf8") : null) }
}

test("opens the sign-in link in the browser and prints only the desktop's URL", async () => {
  const open = await browser()
  const result = await run(["desktop", id], { BROWSER: open.command })
  expect(result.code).toBe(0)
  expect(result.stdout.trim()).toBe(link.url)
  expect(result.stdout).not.toContain("ticket")
  expect(result.stderr).toContain("opening it in your browser")
  expect(desktopCalls()).toEqual([{ method: "POST", path: `/v1/sandboxes/${id}/desktop`, body: {} }])
  expect(await waitFor(open.opened, 5_000, "the browser")).toBe(link.loginUrl)
})

test("--no-open, or no browser to open, prints the 60 s sign-in link instead", async () => {
  const open = await browser()
  const kept = await run(["desktop", id, "--no-open"], { BROWSER: open.command })
  expect(kept.code).toBe(0)
  expect(kept.stdout.trim()).toBe(link.url)
  expect(kept.stderr).toContain(`sign in within 60 s: ${link.loginUrl}`)
  const none = await run(["desktop", "desk"])
  expect(none.code).toBe(0)
  expect(none.stderr).toContain(`sign in within 60 s: ${link.loginUrl}`)
  expect(open.opened()).toBeNull()
})

test("--json prints the API's answer and opens nothing", async () => {
  const open = await browser()
  const result = await run(["desktop", id, "--json"], { BROWSER: open.command })
  expect(result.code).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual(link)
  expect(open.opened()).toBeNull()
})

test("share screen --control prints the private desktop sign-in link without opening it", async () => {
  const open = await browser()
  const result = await run(["share", "desk", "screen", "--control"], { BROWSER: open.command })
  expect(result.code).toBe(0)
  expect(result.stdout.trim()).toBe(link.loginUrl)
  expect(result.stderr).toContain("60 s")
  expect(result.stderr).toContain("desktop")
  expect(result.stderr).toContain("--stop")
  expect(result.stderr).not.toContain(link.loginUrl)
  expect(open.opened()).toBeNull()
  expect(desktopCalls()).toEqual([{ method: "POST", path: `/v1/sandboxes/${id}/desktop`, body: { share: true } }])
  const json = await run(["share", id, "screen", "--control", "--json"])
  expect(JSON.parse(json.stdout)).toEqual({ url: link.loginUrl, control: true, sandboxId: id })
  signIn = false
  const missing = await run(["share", id, "screen", "--control"])
  expect(missing.code).not.toBe(0)
  expect(missing.stdout).toBe("")
})

test("control is explicit and cannot be combined with view-only share options", async () => {
  for (const args of [["tty:main"], ["--list"], ["--revoke", "share_abcdefghijklmnop"], ["screen", "--ttl", "2h"], ["screen", "--socket", "/tmp/X1"], ["screen", "--mode", "vnc"], ["screen", "--quality", "low"], ["screen", "--keys", "full"], ["screen", "--record", "demo"], ["screen", "--segment-seconds", "2"]]) {
    expect((await run(["share", id, "--control", ...args])).code).not.toBe(0)
  }
  expect(desktopCalls()).toHaveLength(0)
})

test("--stop ends the link and resolves names through the destructive path", async () => {
  const result = await run(["desktop", id, "--stop"])
  expect(result.code).toBe(0)
  expect(result.stdout).toBe("")
  expect(desktopCalls()).toEqual([{ method: "DELETE", path: `/v1/sandboxes/${id}/desktop`, body: null }])
  const json = await run(["desktop", id, "--stop", "--json"])
  expect(JSON.parse(json.stdout)).toEqual({ ended: true })
  const byName = await run(["desktop", "desk", "--stop"])
  expect(byName.code).toBe(0)
  expect(calls.some((call) => call.path === "/v1/sandboxes/desk/resolve")).toBe(true)
})

test("the API's refusal is the error, and bad usage sends nothing", async () => {
  refusal = { status: 409, error: "no_desktop", message: "This sandbox has no desktop: create one with --image desktop." }
  const refused = await run(["desktop", id])
  expect(refused.code).not.toBe(0)
  expect(refused.stderr).toContain("--image desktop")
  calls.length = 0
  for (const args of [["desktop"], ["desktop", id, "extra"], ["desktop", id, "--stop", "--", ""], ["desktop", id, "--stop", "--", "", "more"], ["desktop", id, "--stop", "--no-open"], ["desktop", id, "--ttl", "2h"], ["desktop", id, "--public"]]) expect((await run(args)).code).not.toBe(0)
  expect(desktopCalls()).toHaveLength(0)
  refusal = null
  const escaped = await run(["desktop", "--", "-desk"])
  expect(escaped.code).toBe(0)
  expect(desktopCalls()).toHaveLength(1)
})

test("create --arch arm64 --open prints the Linux desktop login, independent of x64 image defaults", async () => {
  const cloudEnv = platformEnv(server.url.toString(), { HOME: root, KYORA_VMS_IMAGE: "full" })
  const result = await cli(["create", "--arch", "arm64", "--open", "--json"], { cwd: root, env: cloudEnv })
  expect(result.code).toBe(0)
  const body = calls.find((call) => call.path === "/v1/sandboxes")?.body
  expect(body).toMatchObject({ arch: "arm64" })
  expect(body).not.toHaveProperty("image")
  expect(JSON.parse(result.stdout).desktopLink).toEqual(link)
  const explicitLinux = await cli(["create", "--os", "linux", "--arch", "arm64"], { cwd: root, env: cloudEnv })
  expect(explicitLinux.code).toBe(0)
  for (const args of [["create", "--os", "windows", "--arch", "arm64"], ["create", "--os", "macos", "--arch", "arm64"], ["create", "--arch", "aarch64"], ["run", "--arch", "arm64", "--", "true"]]) {
    expect((await cli(args, { cwd: root, env: cloudEnv })).code).not.toBe(0)
  }
  const direct = await run(["create", "--arch", "arm64"])
  expect(direct.code).not.toBe(0)
  expect(direct.stderr).toContain("--arch arm64 needs kyora cloud")
  expect(calls.filter((call) => call.path === "/v1/sandboxes")).toHaveLength(2)
})

test("create --open: the new sandbox's desktop in the browser, and still only the id on stdout", async () => {
  const open = await browser()
  const result = await run(["create", "desk", "--image", "desktop", "--open"], { BROWSER: open.command })
  expect([result.code, result.stdout.trim()]).toEqual([0, id])
  expect(result.stderr).not.toContain(link.url)
  expect(result.stderr).toContain("opening it in your browser")
  expect(desktopCalls()).toEqual([{ method: "POST", path: `/v1/sandboxes/${id}/desktop`, body: {} }])
  expect(await waitFor(open.opened, 5_000, "the browser")).toBe(link.loginUrl)
  const headless = await run(["create", "desk", "--image", "desktop", "--open"])
  expect(headless.stderr).toContain(`sign in within 60 s: ${link.loginUrl}`)
})

test("create --open says the desktop's URL when the link comes without a sign-in link, and opens nothing", async () => {
  signIn = false
  const open = await browser()
  const result = await run(["create", "desk", "--open"], { BROWSER: open.command })
  expect([result.code, result.stdout.trim()]).toEqual([0, id])
  expect(result.stderr).toContain(`desktop: ${link.url}`)
  expect(open.opened()).toBeNull()
})

test("create without --open asks for no desktop; --open --json is one object with the link, and opens nothing", async () => {
  expect((await run(["create", "desk"])).code).toBe(0)
  expect(desktopCalls()).toHaveLength(0)
  const open = await browser()
  const result = await run(["create", "desk", "--open", "--json"], { BROWSER: open.command })
  expect(JSON.parse(result.stdout)).toEqual({ ...created, desktopLink: link })
  expect(open.opened()).toBeNull()
})

test("create --open asks again while the desktop of a new sandbox is still coming up, unless final", async () => {
  refusal = { status: 502, error: "desktop_failed", message: "The desktop did not start in the sandbox; try again." }
  refusals = 1
  const result = await run(["create", "desk", "--open"])
  expect([result.code, result.stdout.trim()]).toEqual([0, id])
  expect(desktopCalls()).toHaveLength(2)
  calls.length = 0
  refusal = { status: 503, error: "desktop_failed", message: "desktop unavailable", retryable: false }
  refusals = null
  const final = await run(["create", "desk", "--open"])
  expect(final.code).not.toBe(0)
  expect(desktopCalls()).toHaveLength(1)
})

test("create --open --json, Ctrl-C while the desktop is asked for: the sandbox is still printed, and stays", async () => {
  hold = true
  const running = spawnCli(["create", "desk", "--open", "--json"], { cwd: root, env: baseEnv(server.url.toString(), { HOME: root }) })
  await waitFor(() => desktopCalls().length > 0, 10_000, "the desktop request")
  running.proc.kill("SIGINT")
  const result = await running.done
  expect(result.code).toBe(130)
  expect(JSON.parse(result.stdout)).toEqual(created)
  expect(result.stderr).toContain(`kyora vms rm ${id}`)
  expect(calls.some((call) => call.method === "DELETE")).toBe(false)
})

test("create --open says a sandbox that ended meanwhile is gone, and that one running is when links are off", async () => {
  refusal = { status: 404, error: "not_found", message: "not found" }
  const off = await run(["create", "desk", "--open"])
  expect(off.code).not.toBe(0)
  expect(off.stderr).toContain(`${id} is running`)
  ended = "expired"
  const gone = await run(["create", "desk", "--open"])
  expect(gone.code).not.toBe(0)
  expect(gone.stderr).toContain(`sandbox ${id} is gone (expired)`)
  expect(gone.stderr).not.toContain("is running")
})

test("create --open on a sandbox without a desktop fails once, and names it by its id, never a name like --all", async () => {
  refusal = { status: 409, error: "no_desktop", message: "This sandbox has no desktop: create one with --image desktop." }
  created.name = "--all"
  const result = await run(["create", "--open", "--", "--all"])
  expect(result.code).not.toBe(0)
  expect(result.stdout.trim()).toBe(id)
  expect(result.stderr).toContain("--image desktop")
  expect(result.stderr).toContain(`try kyora vms desktop ${id}, or end it with kyora vms rm ${id}`)
  expect(result.stderr).not.toContain("rm --all")
  expect(desktopCalls()).toHaveLength(1)
  expect(calls.some((call) => call.method === "DELETE")).toBe(false)
})

test("library client exposes openDesktop, endDesktop and arch", async () => {
  const client = new VmsClient({ url: server.url.origin, key: "kyora_test" })
  const sandbox = await client.create({ arch: "arm64" })
  expect(sandbox.id).toBe(id)
  expect(calls.find((call) => call.path === "/v1/sandboxes")?.body).toMatchObject({ arch: "arm64" })
  const opened: DesktopLink = await client.openDesktop(id)
  expect(opened).toEqual(link)
  const shared: DesktopLink = await client.openDesktop(id, undefined, { share: true })
  expect(shared).toEqual(link)
  await client.endDesktop(id)
  expect(desktopCalls()).toEqual([
    { method: "POST", path: `/v1/sandboxes/${id}/desktop`, body: {} },
    { method: "POST", path: `/v1/sandboxes/${id}/desktop`, body: { share: true } },
    { method: "DELETE", path: `/v1/sandboxes/${id}/desktop`, body: null },
  ])
})

test("completion includes desktop as a subcommand and sandbox target", () => {
  for (const shell of ["bash", "zsh", "fish"]) {
    expect(completion(shell)).toContain("desktop")
  }
})
