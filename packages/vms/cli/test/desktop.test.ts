import { expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { chmod, copyFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { baseEnv, cli, platformEnv, spawnCli, waitFor, windowsTool } from "./support/fixtures"
import { calls, control, created, desktopCalls, id, link, root, server, state, useDesktop } from "./support/desktop"

setDefaultTimeout(30_000)
useDesktop()

const run = (args: string[], extra: Record<string, string | undefined> = {}) => cli(args, { cwd: root, env: baseEnv(server.url.toString(), { HOME: root, ...extra }) })

// fake browser script that records the url it was asked to open
async function browser(): Promise<{ command: string; opened: () => string | null }> {
  const file = join(root, "opened.txt")
  const command = join(root, "browser")
  await writeFile(command, `#!/bin/sh\nprintf '%s' "$1" > '${file}'\n`)
  await chmod(command, 0o755)
  if (process.platform === "win32") await copyFile(windowsTool("shim"), `${command}.exe`)
  return { command: process.platform === "win32" ? `${command}.exe` : command, opened: () => (existsSync(file) ? readFileSync(file, "utf8") : null) }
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

test("share screen --control prints a durable link without opening it, and how to end it", async () => {
  const open = await browser()
  const result = await run(["share", "desk", "screen", "--control"], { BROWSER: open.command })
  expect(result.code).toBe(0)
  expect(result.stdout.trim()).toBe(control.url)
  expect(result.stderr).toContain(control.expiresAt)
  expect(result.stderr).toContain(`--revoke ${control.id}`)
  expect(result.stderr).not.toContain("kctl_")
  expect(open.opened()).toBeNull()
  expect(desktopCalls()).toEqual([{ method: "POST", path: `/v1/sandboxes/${id}/desktop`, body: { share: true, ttlSeconds: 7200 } }])
  const json = await run(["share", id, "screen", "--control", "--ttl", "30m", "--json"])
  expect(JSON.parse(json.stdout)).toEqual({ url: control.url, control: true, sandboxId: id, id: control.id, expiresAt: control.expiresAt })
  expect(desktopCalls().at(-1)!.body).toEqual({ share: true, ttlSeconds: 1800 })
})

test("an account without durable links gets the 60 s link and is told so; an older server is one plain sentence", async () => {
  state.durable = "off"
  const short = await run(["share", id, "screen", "--control"])
  expect(short.code).toBe(0)
  expect(short.stdout.trim()).toBe(link.loginUrl)
  expect(short.stderr).toContain("must be opened within 60 s")
  expect(short.stderr).not.toContain("--ttl")
  expect(short.stderr).not.toContain(link.loginUrl)
  const json = await run(["share", id, "screen", "--control", "--json"])
  expect(JSON.parse(json.stdout)).toEqual({ url: link.loginUrl, control: true, sandboxId: id })
  state.signIn = false
  const missing = await run(["share", id, "screen", "--control"])
  expect(missing.code).not.toBe(0)
  expect(missing.stdout).toBe("")
  state.durable = "older"
  const older = await run(["share", id, "screen", "--control"])
  expect(older.code).not.toBe(0)
  expect(older.stdout).toBe("")
  expect(older.stderr).toContain("too old for durable control links")
})

test("the 60 s link says that --ttl did not apply, with --json too, and never shows the link on stderr", async () => {
  state.durable = "off"
  for (const flags of [[], ["--json"]]) {
    const result = await run(["share", id, "screen", "--control", "--ttl", "30m", ...flags])
    expect(result.code).toBe(0)
    if (flags.length) expect(JSON.parse(result.stdout)).toEqual({ url: link.loginUrl, control: true, sandboxId: id })
    else expect(result.stdout.trim()).toBe(link.loginUrl)
    expect(result.stderr).toContain("must be opened within 60 s")
    expect(result.stderr).toContain("--ttl did not apply")
    expect(result.stderr).not.toContain("ticket-t1")
  }
})

test("an empty value of any share flag is refused before a request", async () => {
  for (const args of [
    ["screen", "--control", "--ttl", ""], ["screen", "--control", "--ttl="], ["screen", "--ttl", ""], ["screen", "--ttl", " "],
    ["screen", "--revoke", ""], ["--revoke", ""], ["--list", "--revoke", ""], ["--list", "--ttl", ""],
    ["screen", "--socket", ""], ["screen", "--xauthority", ""], ["screen", "--quality", ""], ["screen", "--mode", ""],
    ["screen", "--keys", ""], ["screen", "--record", ""], ["screen", "--record", "demo", "--segment-seconds", ""],
  ]) {
    const result = await run(["share", "desk", ...args])
    expect([args.join(" "), result.code, result.stdout]).toEqual([args.join(" "), 125, ""])
  }
  expect(calls).toHaveLength(0)
})

test("a control link is success only when the answer is complete, and the error never shows it", async () => {
  const { id: _id, ...noId } = control
  const { url: _url, ...noUrl } = control
  const { expiresAt: _end, ...noEnd } = control
  for (const share of [undefined, null, {}, noId, noUrl, noEnd, { ...control, id: "" }, { ...control, url: "https://pc.kyora.run/" }, { ...control, url: 7 }, { ...control, expiresAt: "soon" }]) {
    for (const flags of [[], ["--json"]]) {
      state.answer = { url: link.url, share }
      const result = await run(["share", id, "screen", "--control", ...flags])
      expect([JSON.stringify(share), result.code === 0, result.stdout]).toEqual([JSON.stringify(share), false, ""])
      expect(result.stderr).toContain("incomplete control link")
      expect(result.stderr).not.toContain("kctl_")
    }
  }
  state.answer = null
  const empty = await run(["share", id, "screen", "--control"])
  expect(empty.code).not.toBe(0)
  expect(empty.stderr).toContain("incomplete control link")
})

test("a share without full control is not reported as a control link", async () => {
  const { control: _control, ...missing } = control
  for (const share of [missing, { ...control, control: false }, { ...control, control: "true" }]) {
    state.answer = { url: link.url, share }
    const result = await run(["share", id, "screen", "--control"])
    expect([result.code === 0, result.stdout]).toEqual([false, ""])
    expect(result.stderr).toContain("incomplete control link")
    expect(result.stderr).not.toContain("kctl_")
  }
})

test("the 60 s link needs a ticket without white space, and the error never shows it", async () => {
  state.durable = "off"
  const whole = link.loginUrl
  try {
    for (const ticket of ["", " ", "ticket t1", "ticket-t1\n", "\tticket-t1"]) {
      link.loginUrl = `${link.url}/_kyora/login#${ticket}`
      const result = await run(["share", id, "screen", "--control"])
      expect([ticket, result.code === 0, result.stdout]).toEqual([ticket, false, ""])
      expect(result.stderr).toContain("did not return a desktop sign-in link")
      expect(result.stderr).not.toContain("/_kyora/login")
    }
  } finally {
    link.loginUrl = whole
  }
})

test("share --revoke says which link ended, and --json stays one object", async () => {
  const result = await run(["share", id, "--revoke", control.id])
  expect([result.code, result.stdout]).toEqual([0, ""])
  expect(result.stderr).toContain(`ended ${control.id}`)
  const json = await run(["share", id, "--revoke", control.id, "--json"])
  expect(JSON.parse(json.stdout)).toEqual({ revoked: control.id })
  expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(Array(2).fill(`/v1/sandboxes/${id}/shares/${control.id}`))
})

test("an image of another system is refused before the create; a plain Linux sandbox's image is left to the server", async () => {
  const env = platformEnv(server.url.toString(), { HOME: root })
  for (const args of [
    ["--os", "windows", "--stealth", "--image", "macos-15"], ["--os", "windows", "--image", "desktop"], ["--os", "macos", "--image", "windows-desktop"],
    ["--os", "macos", "--image", "desktop"], ["--stealth", "--image", "windows-desktop"], ["--os", "linux", "--stealth", "--image", "macos-15-desktop"], ["--arch", "arm64", "--image", "windows-ci"],
  ]) {
    const result = await cli(["create", ...args], { cwd: root, env })
    expect([args.join(" "), result.code]).toEqual([args.join(" "), 125])
    expect(result.stderr).toContain(`--image ${args.at(-1)} is a`)
  }
  expect(calls).toHaveLength(0)
  for (const args of [["--image", "macos-15"], ["--os", "linux", "--image", "windows-tools"], ["--os", "windows", "--stealth", "--image", "windows-desktop"], ["--os", "macos", "--image", "macos-15-desktop"], ["--arch", "arm64", "--image", "desktop"], ["--stealth", "--image", "desktop"]]) {
    expect([args.join(" "), (await cli(["create", ...args], { cwd: root, env })).code]).toEqual([args.join(" "), 0])
  }
})

test("share --list says which links have control", async () => {
  const listed = await run(["share", id, "--list"])
  expect(listed.code).toBe(0)
  expect(listed.stdout).toContain(`${control.id}  control  ${control.expiresAt}`)
})

test("control is explicit and cannot be combined with view-only share options", async () => {
  for (const args of [["tty:main"], ["--list"], ["--revoke", "share_abcdefghijklmnop"], ["screen", "--ttl", "25h"], ["screen", "--ttl", "0"], ["screen", "--socket", "/tmp/X1"], ["screen", "--mode", "vnc"], ["screen", "--quality", "low"], ["screen", "--keys", "full"], ["screen", "--record", "demo"], ["screen", "--segment-seconds", "2"]]) {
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
  state.refusal = { status: 409, error: "no_desktop", message: "This sandbox has no desktop: create one with --image desktop." }
  const refused = await run(["desktop", id])
  expect(refused.code).not.toBe(0)
  expect(refused.stderr).toContain("--image desktop")
  calls.length = 0
  for (const args of [["desktop"], ["desktop", id, "extra"], ["desktop", id, "--stop", "--", ""], ["desktop", id, "--stop", "--", "", "more"], ["desktop", id, "--stop", "--no-open"], ["desktop", id, "--ttl", "2h"], ["desktop", id, "--public"]]) expect((await run(args)).code).not.toBe(0)
  expect(desktopCalls()).toHaveLength(0)
  state.refusal = null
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
  for (const args of [["create", "--os", "windows", "--arch", "arm64"], ["create", "--os", "macos", "--arch", "arm64"], ["create", "--arch", "aarch64"], ["create", "--arch", "arm64", "--stealth"], ["run", "--arch", "arm64", "--", "true"]]) {
    expect((await cli(args, { cwd: root, env: cloudEnv })).code).not.toBe(0)
  }
  const direct = await run(["create", "--arch", "arm64"])
  expect(direct.code).not.toBe(0)
  expect(direct.stderr).toContain("--arch arm64 needs kyora cloud")
  expect(calls.filter((call) => call.path === "/v1/sandboxes")).toHaveLength(2)
})

test("create --stealth --open uses the cloud GPU image even with a default Linux image", async () => {
  const env = platformEnv(server.url.toString(), { HOME: root, KYORA_VMS_IMAGE: "full" })
  for (const args of [["create", "--stealth", "--open", "--json"], ["create", "--os", "linux", "--stealth", "--open", "--json"]]) {
    calls.length = 0
    const result = await cli(args, { cwd: root, env })
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).desktopLink).toEqual(link)
    const body = calls.find((call) => call.path === "/v1/sandboxes" && call.method === "POST")!.body
    expect(body).toMatchObject({ stealth: true })
    expect(body).not.toHaveProperty("image")
    expect(body).not.toHaveProperty("os")
  }
  calls.length = 0
  const mac = await cli(["create", "--os", "macos", "--stealth"], { cwd: root, env })
  expect(mac.code).not.toBe(0)
  expect(mac.stderr).toContain("--stealth requires Linux or Windows")
  const direct = await run(["create", "--stealth"])
  expect(direct.code).not.toBe(0)
  expect(direct.stderr).toContain("--stealth needs kyora cloud")
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(0)
})

test("create --os windows --stealth --open selects windows-desktop and returns its sign-in link", async () => {
  const args = ["create", "--os", "windows", "--stealth", "--open", "--json"]
  expect((await run(args)).code).not.toBe(0)
  expect(calls).toHaveLength(0)
  const result = await cli(args, { cwd: root, env: platformEnv(server.url.toString(), { HOME: root, KYORA_VMS_IMAGE: "full" }) })
  expect(result.code).toBe(0)
  expect(calls[0]?.body).toMatchObject({ os: "windows", stealth: true, image: "windows-desktop" })
  expect(JSON.parse(result.stdout).desktopLink).toEqual(link)
  expect(desktopCalls()).toHaveLength(1)
})

test("a Windows display size needs the desktop image and is sent with the create", async () => {
  const env = platformEnv(server.url.href, { HOME: root })
  for (const flags of [[], ["--image", "windows-ci"], ["--stealth", "--image", "windows-ci"]]) {
    const result = await cli(["create", "--os", "windows", "--display", "1440p", ...flags], { cwd: root, env })
    expect(result.stderr).toContain("To set a Windows display size, use --image windows-desktop.")
    expect(result.code).not.toBe(0)
  }
  expect(calls).toHaveLength(0)
  for (const [size, width, height] of [["720p", 1280, 720], ["1440p", 2560, 1440], ["900x1440", 900, 1440]] as const) {
    expect((await cli(["create", "--os", "windows", "--stealth", "--display", size], { cwd: root, env })).code).toBe(0)
    expect(calls.at(-1)?.body).toMatchObject({ os: "windows", stealth: true, image: "windows-desktop", display: { width, height } })
  }
  expect((await cli(["create", "--os", "windows", "--image", "windows-desktop", "--display", "1440p"], { cwd: root, env })).code).toBe(0)
  expect(calls.at(-1)?.body).toMatchObject({ os: "windows", image: "windows-desktop", display: { width: 2560, height: 1440 } })
  expect(calls.at(-1)?.body).not.toHaveProperty("stealth")
})

test("Windows creates choose the stealth desktop independently of --open and honor --image", async () => {
  const env = platformEnv(server.url.toString(), { HOME: root, KYORA_VMS_IMAGE: "full" })
  for (const flags of [[], ["--stealth"], ["--open"], ["--stealth", "--image", "desktop"], ["--stealth", "--image", "windows-ci"], ["--stealth", "--open", "--image", "windows-ci"]]) {
    calls.length = 0
    const result = await cli(["create", "--os", "windows", ...flags], { cwd: root, env })
    expect(result.code).toBe(0)
    if (flags.includes("windows-ci")) expect(calls[0]?.body).toMatchObject({ image: "windows-ci" })
    else if (flags.includes("--stealth")) expect(calls[0]?.body).toMatchObject({ image: "windows-desktop" })
    else expect(calls[0]?.body).not.toHaveProperty("image")
    expect(desktopCalls()).toHaveLength(flags.includes("--open") ? 1 : 0)
  }
})

test("create --os macos --open supports default and explicit desktop images", async () => {
  const env = platformEnv(server.url.toString(), { HOME: root, KYORA_VMS_IMAGE: "full" })
  const defaultImg = await cli(["create", "--os", "macos", "--open", "--json"], { cwd: root, env })
  expect(defaultImg.code).toBe(0)
  expect(calls[0]?.body).toMatchObject({ os: "macos" })
  expect(calls[0]?.body).not.toHaveProperty("image")
  expect(JSON.parse(defaultImg.stdout).desktopLink).toEqual(link)
  calls.length = 0
  const namedImg = await cli(["create", "--os", "macos", "--image", "macos-15", "--open", "--json"], { cwd: root, env })
  expect(namedImg.code).toBe(0)
  expect(calls[0]?.body).toMatchObject({ os: "macos", image: "macos-15" })
  expect(JSON.parse(namedImg.stdout).desktopLink).toEqual(link)
})

test("Linux stealth uses the cloud desktop by default and for --image desktop", async () => {
  const env = platformEnv(server.url.href, { HOME: root, KYORA_VMS_IMAGE: "full" })
  for (const flags of [[], ["--image", "desktop"], ["--image", "desktop", "--open", "--json"]]) {
    calls.length = 0
    expect((await cli(["create", "--stealth", ...flags], { cwd: root, env })).code).toBe(0)
    expect(calls[0]?.body).toMatchObject({ stealth: true })
    expect(calls[0]?.body).not.toHaveProperty("image")
    expect(desktopCalls()).toHaveLength(flags.includes("--open") ? 1 : 0)
  }
})

test("stealth honors a fleet image even with a matching account image lock", async () => {
  const env = platformEnv(server.url.href, { HOME: root })
  await writeFile(join(root, "kyora.image.lock"), JSON.stringify({ version: 1, images: { custom: { ref: "custom@1", digest: `sha256:${"0".repeat(64)}` } } }))
  expect((await cli(["create", "--stealth", "--image", "custom"], { cwd: root, env })).code).toBe(0)
  expect(calls[0]?.body).toMatchObject({ stealth: true, image: "custom" })
})

test("only create accepts --stealth", async () => {
  for (const verb of ["run", "new"]) {
    const result = await run([verb, "--stealth", "--", "true"])
    expect(result.code).toBe(125)
    expect(result.stderr).toContain(`${verb} does not take --stealth`)
  }
  expect(calls).toHaveLength(0)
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
  state.signIn = false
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
  state.refusal = { status: 502, error: "desktop_failed", message: "The desktop did not start in the sandbox; try again." }
  state.refusals = 1
  const result = await run(["create", "desk", "--open"])
  expect([result.code, result.stdout.trim()]).toEqual([0, id])
  expect(desktopCalls()).toHaveLength(2)
  calls.length = 0
  state.refusal = { status: 503, error: "desktop_failed", message: "desktop unavailable", retryable: false }
  state.refusals = null
  const final = await run(["create", "desk", "--open"])
  expect(final.code).not.toBe(0)
  expect(desktopCalls()).toHaveLength(1)
})

test("create --open --json, Ctrl-C while the desktop is asked for: the sandbox is still printed, and stays", async () => {
  state.hold = true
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
  state.refusal = { status: 404, error: "not_found", message: "not found" }
  const off = await run(["create", "desk", "--open"])
  expect(off.code).not.toBe(0)
  expect(off.stderr).toContain(`${id} is running`)
  state.ended = "expired"
  const gone = await run(["create", "desk", "--open"])
  expect(gone.code).not.toBe(0)
  expect(gone.stderr).toContain(`sandbox ${id} is gone (expired)`)
  expect(gone.stderr).not.toContain("is running")
})

test("create --open on a sandbox without a desktop fails once, and names it by its id, never a name like --all", async () => {
  state.refusal = { status: 409, error: "no_desktop", message: "This sandbox has no desktop: create one with --image desktop." }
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

test("help documents --stealth for users", async () => {
  const result = await run(["--help"])
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("--stealth")
  expect(result.stdout).toContain("dedicated GPU")
  expect(result.stdout).toContain("windows-desktop")
})

test("completion includes desktop as a subcommand and sandbox target", async () => {
  for (const shell of ["bash", "zsh", "fish"]) {
    const result = await run(["completion", shell])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("desktop")
  }
})

test("a desktop queued past --wait still boots without cancelling the ticket", async () => {
  const polls: string[] = []
  const queued = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname
    if (request.method === "POST" && path === "/v1/sandboxes") {
      const body = await request.json() as { wait?: number }
      if (body.wait !== 1) return new Response(null, { status: 400 })
      await Bun.sleep(1050)
      return Response.json({ status: "queued", ticket: "desktop", ahead: 0 }, { status: 202 })
    }
    if (path === "/v1/queue/desktop") {
      polls.push(request.method)
      return Response.json(created)
    }
    return new Response(null, { status: 404 })
  } })
  try {
    await Promise.all(["linux", "windows"].map(async (os) => {
      const result = await cli(["create", "--os", os, "--stealth", "--wait", "1s", "--json"], { env: platformEnv(queued.url.origin), cwd: root })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout).id).toBe(id)
    }))
    expect(polls).toEqual(["GET", "GET"])
  } finally {
    queued.stop(true)
  }
})
