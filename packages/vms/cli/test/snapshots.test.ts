import { expect, test } from "bun:test"
import { baseEnv, cli, spawnCli, waitFor } from "./support/fixtures"
import { calls, makeSandbox, makeSnapshot, root, SANDBOX_ID, server, state, useSnapshots } from "./support/snapshots"

useSnapshots()

const run = (args: string[]) => cli(args, { cwd: root, env: baseEnv(server.url.toString(), { HOME: root, KYORA_VMS_POLL_MS: "1" }) })

test("snapshot posts no kind by default and polls until ready, printing only the id", async () => {
  const result = await run(["snapshot", SANDBOX_ID])
  expect(result.code).toBe(0)
  expect(result.stdout).toBe("snap_1\n")
  expect(result.stderr).toContain("snap_1")
  const post = calls.find((call) => call.method === "POST")!
  expect(post.path).toBe(`/v1/sandboxes/${SANDBOX_ID}/snapshots`)
  expect(post.body).toEqual({})
  expect(calls.filter((call) => call.method === "GET" && call.path === "/v1/snapshots/snap_1").length).toBeGreaterThan(0)
})

test("snapshot --full --name --ttl sends kind, name and ttlDays; a partial day is a usage error", async () => {
  const result = await run(["snapshot", SANDBOX_ID, "--full", "--name", "n", "--ttl", "7d"])
  expect(result.code).toBe(0)
  expect(calls.find((call) => call.method === "POST")!.body).toEqual({ kind: "full", name: "n", ttlDays: 7 })
  calls.length = 0
  const bad = await run(["snapshot", SANDBOX_ID, "--ttl", "36h"])
  expect(bad.code).not.toBe(0)
  expect(bad.stderr).toContain("--ttl")
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(0)
})

test("snapshot --no-wait does not poll and --json prints the snapshot", async () => {
  const noWait = await run(["snapshot", SANDBOX_ID, "--no-wait"])
  expect(noWait.code).toBe(0)
  expect(noWait.stdout).toBe("snap_1\n")
  expect(noWait.stderr).toContain("kyora vms snapshot show snap_1")
  expect(calls.filter((call) => call.method === "GET")).toHaveLength(0)
  const json = await run(["snapshot", SANDBOX_ID, "--json"])
  expect(json.code).toBe(0)
  expect(JSON.parse(json.stdout).id).toBe("snap_1")
  expect(JSON.parse(json.stdout).status).toBe("ready")
})

test("a failed snapshot and a refused full snapshot exit non-zero with the server text", async () => {
  state.snapshotOutcome = "failed"
  const failed = await run(["snapshot", SANDBOX_ID])
  expect(failed.code).not.toBe(0)
  expect(failed.stderr).toContain("the disk exploded")
  state.snapshotOutcome = "ready"
  state.snapshotError = { status: 403, body: { error: "full_snapshots_not_allowed", message: "full snapshots are not allowed for this account" } }
  const refused = await run(["snapshot", SANDBOX_ID, "--full"])
  expect(refused.code).not.toBe(0)
  expect(refused.stderr).toContain("full snapshots are not allowed for this account")
})

test("snapshot ls and snapshots never print the machine a snapshot is on", async () => {
  state.snapshotList = [makeSnapshot({ node: "machine-x" })]
  for (const args of [["snapshot", "ls"], ["snapshots"], ["snapshots", "ls"]]) {
    const result = await run(args)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("snap_1")
    expect(result.stdout).not.toContain("machine-x")
    expect(result.stderr).not.toContain("machine-x")
  }
  const json = await run(["snapshot", "ls", "--json"])
  expect(JSON.parse(json.stdout).snapshots[0].id).toBe("snap_1")
})

test("snapshot show prints fields and snapshot rm reports a missing one with exit 1", async () => {
  const shown = await run(["snapshot", "show", "snap_1"])
  expect(shown.code).toBe(0)
  expect(shown.stdout).toContain("id: snap_1")
  expect(shown.stdout).toContain("kind: fs")
  state.missingSnapshots = new Set(["snap_b"])
  const removed = await run(["snapshot", "rm", "snap_a", "snap_b", "--json"])
  expect(removed.code).toBe(1)
  expect(JSON.parse(removed.stdout)).toEqual({ deleted: ["snap_a"], missing: ["snap_b"] })
  expect(removed.stderr).toContain("snap_b")
})

test("restore resolves a snapshot by name, posts the create spec and polls until running", async () => {
  state.snapshotList = [makeSnapshot({ id: "snap_x", name: "my-snap" })]
  const result = await run(["restore", "my-snap", "--size", "m", "--name", "r1"])
  expect(result.code).toBe(0)
  expect(result.stdout).toBe("sb_restored1\n")
  const post = calls.find((call) => call.method === "POST" && call.path === "/v1/sandboxes")!
  expect(post.body).toMatchObject({ fromSnapshot: "snap_x", name: "r1", vcpus: 4, memoryMb: 8192 })
  expect(calls.some((call) => call.method === "GET" && call.path === "/v1/sandboxes/sb_restored1")).toBe(true)
})

test("restore --no-resume, --image and a failed restore", async () => {
  const noResume = await run(["restore", "snap_x", "--no-resume"])
  expect(noResume.code).toBe(0)
  expect(calls.find((call) => call.method === "POST" && call.path === "/v1/sandboxes")!.body).toMatchObject({ fromSnapshot: "snap_x", resume: false })
  calls.length = 0
  const image = await run(["restore", "snap_x", "--image", "x"])
  expect(image.code).not.toBe(0)
  expect(image.stderr).toContain("restore boots the snapshot's image")
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(0)
  state.restoreOutcome = "failed"
  const failed = await run(["restore", "snap_x"])
  expect(failed.code).not.toBe(0)
  expect(failed.stderr).toContain("restore of snap_x into sb_restored1 failed")
})

test("an ambiguous snapshot name is a usage error listing the ids", async () => {
  state.snapshotList = [makeSnapshot({ id: "snap_1", name: "dup" }), makeSnapshot({ id: "snap_2", name: "dup" })]
  const result = await run(["restore", "dup"])
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain("snap_1")
  expect(result.stderr).toContain("snap_2")
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(0)
  const missing = await run(["snapshot", "show", "nope"])
  expect(missing.code).not.toBe(0)
  expect(missing.stderr).toContain("no snapshot named nope")
})

test("ls --label sends both labels and filters; a bad label is a usage error", async () => {
  state.sandboxesList = [
    makeSandbox({ id: "sb_match1", name: "match", labels: { team: "a", env: "prod" } }),
    makeSandbox({ id: "sb_other1", name: "other", labels: { team: "a", env: "dev" } }),
  ]
  const result = await run(["ls", "--label", "team=a", "--label", "env=prod"])
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("match")
  expect(result.stdout).not.toContain("other")
  const list = calls.find((call) => call.method === "GET" && call.path === "/v1/sandboxes")!
  expect(list.query.getAll("label")).toEqual(["team=a", "env=prod"])
  calls.length = 0
  const bad = await run(["ls", "--label", "bad"])
  expect(bad.code).not.toBe(0)
  expect(bad.stderr).toContain("--label takes key=value")
  expect(calls.filter((call) => call.path === "/v1/sandboxes")).toHaveLength(0)
  const positional = await run(["ls", "match", "--label", "team=a"])
  expect(positional.code).not.toBe(0)
})

test("a rate-limited poll waits and asks again instead of failing the snapshot", async () => {
  state.busyPolls = 2
  const result = await run(["snapshot", SANDBOX_ID])
  expect(result.code).toBe(0)
  expect(result.stdout).toBe("snap_1\n")
})

test("restore names the region, never the machine", async () => {
  state.sandboxExtra = { node: "machine-x", region: "eu" }
  const result = await run(["restore", "snap_x"])
  expect(result.code).toBe(0)
  expect(result.stderr).toContain("eu")
  expect(result.stderr).not.toContain("machine-x")
})

test("snapshot rm resolves every name before it deletes anything", async () => {
  const result = await run(["snapshot", "rm", "snap_a", "no-such-name", "--json"])
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain("no snapshot named no-such-name")
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0)
})

test("ls --label refuses a key given twice", async () => {
  const result = await run(["ls", "--label", "team=a", "--label", "team=b"])
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain("--label team is given twice")
})

test("a snapshot quota or refusal points at snapshots, never at sandboxes", async () => {
  for (const code of ["snapshot_quota", "quota_exceeded"]) {
    state.snapshotError = { status: 429, body: { error: code, message: "you have 3 snapshots" } }
    const result = await run(["snapshot", SANDBOX_ID])
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("kyora vms snapshot rm <snap>")
    expect(result.stderr).not.toContain("concurrent sandboxes")
  }
  state.snapshotError = { status: 403, body: { error: "full_snapshots_not_allowed", message: "no full snapshots" } }
  const full = await run(["snapshot", SANDBOX_ID, "--full"])
  expect(full.stderr).toContain("leave out --full")
  expect(full.stderr).not.toContain("--network open")
})

test("a restore that fails after the create destroys its sandbox", async () => {
  state.restoreOutcome = "failed"
  const result = await run(["restore", "snap_x"])
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain("sb_restored1 was destroyed")
  expect(calls.some((call) => call.method === "DELETE" && call.path === "/v1/sandboxes/sb_restored1")).toBe(true)
})

test("snapshot rm keeps going past a refusal and reports it", async () => {
  state.busySnapshots = new Set(["snap_busy"])
  const result = await run(["snapshot", "rm", "snap_a", "snap_busy", "snap_c", "--json"])
  expect(result.code).toBe(1)
  const report = JSON.parse(result.stdout)
  expect(report.deleted).toEqual(["snap_a", "snap_c"])
  expect(report.missing).toEqual([])
  expect(report.failed[0].id).toBe("snap_busy")
})

test("ls --label __proto__=x is sent as a label, not dropped", async () => {
  state.sandboxesList = [makeSandbox({ id: "sb_plain11", name: "plain", labels: {} })]
  const result = await run(["ls", "--label", "__proto__=x"])
  expect(result.code).toBe(0)
  expect(result.stdout).not.toContain("plain")
  expect(calls.find((call) => call.path === "/v1/sandboxes")!.query.getAll("label")).toEqual(["__proto__=x"])
})

test("list filters labels, follows paging and manages ports", async () => {
  state.sandboxesList = [
    makeSandbox({ id: "sb_match1", labels: { team: "a", env: "prod" } }),
    makeSandbox({ id: "sb_other1", labels: { team: "a" } }),
    makeSandbox({ id: "sb_none11", labels: {} }),
  ]
  const list = async (...args: string[]) => JSON.parse((await run(["ls", ...args, "--json"])).stdout).sandboxes.map((sandbox: { id: string }) => sandbox.id)
  expect(await list("--label", "team=a", "--label", "env=prod")).toEqual(["sb_match1"])
  expect(calls.at(-1)!.query.getAll("label")).toEqual(["team=a", "env=prod"])
  calls.length = 0
  await list()
  expect(calls.at(-1)!.query.toString()).toBe("")
  state.listPaging = true
  expect(await list()).toEqual(["sb_page1", "sb_page2"])
  state.listPaging = false
  state.snapshotPaging = true
  expect(JSON.parse((await run(["snapshots", "--json"])).stdout).snapshots.map((snapshot: { id: string }) => snapshot.id)).toEqual(["snap_p1", "snap_p2"])
  state.snapshotPaging = false
  calls.length = 0
  const exposure = JSON.parse((await run(["expose", "sb_test", "3000", "--name", "my-app", "--public", "--json"])).stdout)
  expect(exposure.url).toBe("https://my-app.kyora.run")
  expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/sandboxes/sb_test/ports", body: { port: 3000, name: "my-app", public: true } })
  expect(JSON.parse((await run(["expose", "sb_test", "--list", "--json"])).stdout).ports[0]!.label).toBe("my-app")
  expect(calls.at(-1)).toMatchObject({ method: "GET", path: "/v1/sandboxes/sb_test/ports" })
  expect(JSON.parse((await run(["expose", "--list", "--json"])).stdout).ports[0]!.label).toBe("my-app")
  expect(calls.at(-1)).toMatchObject({ method: "GET", path: "/v1/ports" })
  expect((await run(["unexpose", "sb_test", "my-app"])).code).toBe(0)
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/sandboxes/sb_test/ports/my-app" })
  expect((await run(["unexpose", "my-app"])).code).toBe(0)
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/ports/my-app" })
}, 30_000)

test("a listing that never stops paging fails instead of passing off a partial list", async () => {
  state.endlessPaging = true
  const result = await run(["snapshots", "--json"])
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("kept answering next_cursor (100 pages)")
  expect(result.stdout).toBe("")
  expect(calls.filter((call) => call.path === "/v1/snapshots")).toHaveLength(100)
}, 15_000)

test("interrupted restore destroys its starting sandbox", async () => {
  const proc = spawnCli(["restore", "snap_x"], { cwd: root, env: baseEnv(server.url.origin, { KYORA_VMS_POLL_MS: "1000" }) })
  await waitFor(() => state.restorePolls === 1)
  proc.proc.kill("SIGINT")
  expect((await proc.done).code).toBe(130)
  expect(calls.some((call) => call.method === "DELETE" && call.path === "/v1/sandboxes/sb_restored1")).toBe(true)
})

test("a 429 poll uses retryAfterMs from the body ahead of the whole-second Retry-After header", async () => {
  const polls: number[] = []
  const limited = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.method === "POST") return Response.json(makeSnapshot({ status: "creating" }), { status: 202 })
    polls.push(Date.now())
    if (polls.length === 1) return Response.json({ error: "snapshot_quota", message: "too many snapshots", retryable: true, retryAfterMs: 1250 }, { status: 429, headers: { "retry-after": "5" } })
    return Response.json(makeSnapshot())
  } })
  try {
    const result = await cli(["snapshot", SANDBOX_ID], { cwd: root, env: baseEnv(limited.url.origin, { KYORA_VMS_POLL_MS: "1" }) })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("snap_1\n")
    expect(polls).toHaveLength(2)
    expect(polls[1]! - polls[0]!).toBeGreaterThanOrEqual(1240)
    expect(polls[1]! - polls[0]!).toBeLessThan(4000)
  } finally {
    limited.stop(true)
  }
}, 10_000)
