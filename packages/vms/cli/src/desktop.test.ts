import { expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { completion } from "./completion"
import { VmsClient, type DesktopLink } from "./library"
import { create } from "./session"
import { calls, desktopCalls, id, link, server, state, useDesktop } from "../test/support/desktop"

setDefaultTimeout(30_000)
useDesktop()

test("Linux stealth gets the desktop timeout for creation and the queue", async () => {
  const client = new VmsClient({ url: server.url.origin, key: "kyora_test" })
  const start = Date.now()
  const now = spyOn(Date, "now").mockReturnValue(start)
  const timeouts = spyOn(AbortSignal, "timeout")
  state.queued = () => now.mockReturnValue(start + 230_000)
  try {
    expect((await client.create({ stealth: true }, { wait: 1 })).id).toBe(id)
    expect(timeouts).toHaveBeenCalledWith(300_000)
  } finally {
    timeouts.mockRestore()
    now.mockRestore()
  }
})

test("a queued desktop can finish booting well after --wait without the CLI cancelling it", async () => {
  const client = new VmsClient({ url: server.url.origin, key: "kyora_test" })
  const start = Date.now()
  const now = spyOn(Date, "now").mockReturnValue(start)
  state.queued = () => now.mockReturnValue(start + 230_000)
  try {
    expect(await create(client, { os: "windows", stealth: true, image: "windows-desktop" }, 1, true)).toBe(0)
    expect(calls.filter((call) => call.path === "/v1/queue/desktop").map((call) => call.method)).toEqual(["GET"])
  } finally {
    now.mockRestore()
  }
})

test("direct vmd desktop requests can omit os and still have time for two boots", async () => {
  const client = new VmsClient({ url: server.url.origin, key: "kvms_test" })
  const timeouts = spyOn(AbortSignal, "timeout")
  try {
    await client.create({ image: "windows-desktop" })
    expect(timeouts).toHaveBeenCalledWith(300_000)
    timeouts.mockClear()
    await client.create({ image: "windows-ci" })
    expect(timeouts).toHaveBeenCalledWith(120_000)
  } finally {
    timeouts.mockRestore()
  }
})

test("the desktop create allows two boots without changing the CI timeout", async () => {
  const client = new VmsClient({ url: server.url.origin, key: "kyora_test" })
  const timeouts = spyOn(AbortSignal, "timeout")
  try {
    await client.create({ os: "windows", stealth: true, image: "windows-desktop" })
    expect(timeouts.mock.calls.some(([ms]) => ms >= 270_000)).toBe(true)
    timeouts.mockClear()
    await client.create({ os: "windows", image: "windows-ci" })
    expect(timeouts).toHaveBeenCalledWith(120_000)
  } finally {
    timeouts.mockRestore()
  }
})

test("library client exposes openDesktop, endDesktop, arch and stealth", async () => {
  const client = new VmsClient({ url: server.url.origin, key: "kyora_test" })
  const sandbox = await client.create({ arch: "arm64" })
  expect(sandbox.id).toBe(id)
  expect(calls.find((call) => call.path === "/v1/sandboxes")?.body).toMatchObject({ arch: "arm64" })
  const stealth = await client.create({ os: "windows", stealth: true, image: "windows-desktop" })
  expect(stealth.id).toBe(id)
  expect(calls.filter((call) => call.path === "/v1/sandboxes")[1]?.body).toMatchObject({ os: "windows", stealth: true, image: "windows-desktop" })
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
