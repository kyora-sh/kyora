import { expect, test } from "bun:test"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { waitFor } from "./support/fixtures"
import { failure, ID, notes, useScenarios } from "./support/scenario"

const scenario = useScenarios()

test("fresh and cached completion candidates reject malicious names and malformed ids", async () => {
  const candidates = [
    { name: "web" }, { name: "$(touch /tmp/kyora-completion-pwned)" }, { name: "bad\nname" }, { name: "sb_0000000000000001" },
    { id: "sb_0000000000000001" }, { id: "sb_us_abcdef_AbCdEfGhIjKlMnOp" }, { id: "sb_$(echo pwned)" },
  ]
  const { cwd, env, server, vms } = await scenario({ intercept: () => Response.json({ sandboxes: candidates }) })
  env.TMPDIR = cwd
  for (let i = 0; i < 2; i++) {
    const result = await vms("__complete")
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout.trimEnd().split("\n")).toEqual(["web", "sb_0000000000000001", "sb_us_abcdef_AbCdEfGhIjKlMnOp"])
  }
  expect(server.requests).toEqual(["GET /v1/sandboxes"])
})

test("bash completion treats substitutions literally and matches the user's prefix", async () => {
  const root = await mkdtemp(join(tmpdir(), "kyora-completion-"))
  const marker = join(root, "executed")
  try {
    const { vms } = await scenario()
    const result = await vms("completion", "bash")
    expect(result.code, result.stderr).toBe(0)
    const script = `${result.stdout}
kyora() { [ "$*" = "vm __complete" ] && printf '%s\n' "$CANDIDATES"; }
COMP_WORDS=(kyora v)
COMP_CWORD=1
_kyora
printf '%s\n' "\${COMPREPLY[@]}"
for group in vm vms; do
  COMP_WORDS=(kyora "$group" att)
  COMP_CWORD=2
  _kyora
  printf '%s\n' "\${COMPREPLY[@]}"
  COMP_WORDS=(kyora "$group" ls --la)
  COMP_CWORD=3
  _kyora
  printf '%s\n' "\${COMPREPLY[@]}"
  COMP_WORDS=(kyora "$group" attach "")
  _kyora
  COMP_WORDS=(kyora "$group" attach "we")
  _kyora
  printf '%s\n' "\${COMPREPLY[@]}"
done
COMP_WORDS=(kyora-vms attach "we")
COMP_CWORD=2
_kyora
printf '%s\n' "\${COMPREPLY[@]}"
COMP_WORDS=(kyora sw)
COMP_CWORD=1
_kyora
printf '%s\n' "\${COMPREPLY[@]}"
`
    const proc = Bun.spawn(["bash", "-c", script], { env: { ...process.env, CANDIDATES: `$(touch ${marker})\nweb\nworker` }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    expect([out, err, code]).toEqual(["vm\nattach\n--label\nweb\nattach\n--label\nweb\nweb\nswitch\n", "", 0])
    expect(await stat(marker).then(() => true, () => false)).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("ls queries eight terminals concurrently and preserves row order", async () => {
  const sandboxes = Array.from({ length: 19 }, (_, i) => ({ id: `sb_${i.toString(16).padStart(16, "0")}`, name: `box-${i}`, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600_000).toISOString(), vcpus: 1, memoryMb: 1024, network: "none" }))
  let active = 0
  let peak = 0
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { spawn } = await scenario({ intercept: async route => {
    if (route === "GET /v1/sandboxes") return Response.json({ sandboxes })
    if (!route.endsWith("/tty/sessions")) return null
    active++
    calls++
    peak = Math.max(peak, active)
    await gate
    active--
    if (route.includes(sandboxes[3]!.id)) return failure(400, "old_machine")
    return Response.json({ sessions: [] })
  } })
  const running = spawn("ls")
  try {
    await waitFor(() => calls >= 8, 3000, "eight terminal requests")
    await Bun.sleep(10)
    expect(calls).toBe(8)
  } finally {
    release()
  }
  const result = await running.done
  expect(result.code, result.stderr).toBe(0)
  expect(peak).toBe(8)
  expect(calls).toBe(19)
  const rows = result.stdout.trimEnd().split("\n").slice(1)
  expect(rows.map(row => row.trim().split(/\s+/)[0])).toEqual(sandboxes.map(s => s.name))
  expect(rows[3]!.trimEnd()).toMatch(/-$/)
})

async function refused(response: Response, direct = false, ttl = "1h") {
  const { server, vms } = await scenario({ intercept: () => response }, direct)
  const result = await vms("ttl", ID, ttl)
  expect(result.code).toBe(125)
  expect(server.requests).toEqual([`PATCH /v1/sandboxes/${ID}`])
  return notes(result.stderr).join("\n")
}

for (const component of ["kyora-node", "kyora-vmd"]) {
  test(`an old ${component} gives a clear metadata update hint`, async () => {
    const direct = component === "kyora-vmd"
    const response = direct ? failure(400, "invalid_request", "only cpuLimit, memoryMb and autoscale can change (not ttlSeconds)") : failure(400, "unknown_method", "unknown method metadata")
    expect(await refused(response, direct)).toBe("sandbox metadata changes are unavailable on this server; update the machine software")
  })
}

test("a modern daemon's TTL cap error is preserved", async () => {
  expect(await refused(failure(400, "invalid_request", "ttlSeconds exceeds this key's cap"), true, "100000s")).toContain("ttlSeconds exceeds this key's cap")
})

test("a cloud-routed old kyora-vmd keeps the update hint, not the busy hint", async () => {
  const message = await refused(failure(409, "vmd_update_required", "metadata changes are unavailable for this sandbox"))
  expect(message).toContain("metadata changes are unavailable for this sandbox; update the machine software, then retry")
  expect(message).not.toContain("one exec at a time")
})
