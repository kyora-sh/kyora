import { expect, test } from "bun:test"
import { checkTarHeaders, fakeServer } from "./server.js"

function entry(name: string, type: string, mode: string) {
  const block = Buffer.alloc(512)
  block.write(name)
  block.write(mode, 100)
  block.write("0001750", 108)
  block.write("0001750", 116)
  block.write("00000000000", 124)
  block.write(type, 156)
  return block
}

test("tar checks include type, mode, ownership and parent directories", () => {
  const file = entry("dir/file", "0", "0000644")
  const dir = entry("dir/", "5", "0000755")
  const check = (body: Buffer) => checkTarHeaders(body, { "dir/file": "" })
  check(Buffer.concat([dir, file]))
  expect(() => check(file)).toThrow("missing tar entries")
  for (const [offset, field] of [[100, "mode"], [108, "uid"], [116, "gid"], [156, "type"]] as const) {
    const body = Buffer.concat([dir, file])
    body[offset] = 50
    expect(() => check(body)).toThrow(`tar dir ${field}`)
  }
})

test("tar checks resolve ustar, pax and GNU entry names and explicit file modes", () => {
  const dir = entry("dir/", "5", "0000755")
  const file = entry("file", "0", "0000700")
  file.write("ustar", 257)
  file.write("dir", 345)
  const archive = Buffer.concat([dir, file])
  checkTarHeaders(archive, { "dir/file": { text: "", mode: 0o700 } })
  expect(() => checkTarHeaders(archive, { "dir/file": "" })).toThrow("mode")
  const path = "dir/" + "é".repeat(75)
  const record = " path=" + path + "\n"
  for (const type of ["x", "L"]) {
    const data = Buffer.alloc(512)
    const length = data.write(type === "x" ? String(Buffer.byteLength(record) + 3) + record : path + "\0")
    const header = entry("metadata", type, "0000644")
    header.write(length.toString(8).padStart(11, "0"), 124)
    const body = Buffer.concat([dir, header, data, entry("short", "0", "0000644"), entry("next", "0", "0000644")])
    checkTarHeaders(body, { [path]: "", next: "" })
  }
})

test("query comparison preserves repeated values across interleaved keys", async () => {
  for (const reversed of [false, true]) {
    const server = await fakeServer([{
      method: "GET", path: "/", query: { a: "1", z: ["b", "a", "b"] }, reply: { status: 204 },
    }], new Map())
    try {
      await fetch(server.baseUrl + (reversed ? "?z=a&a=1&z=b&z=b" : "?z=b&a=1&z=a&z=b"))
      if (reversed) expect(server.verify).toThrow("query z")
      else server.verify()
    } finally {
      server.close()
    }
  }
})

test("reply latency does not count towards backoff", async () => {
  const server = await fakeServer([
    { method: "GET", path: "/", reply: { status: 200, delayMs: 200, chunks: ["a", "b"], chunkDelayMs: 200 } },
    { method: "GET", path: "/", minDelayMs: 350, reply: { status: 204 } },
  ], new Map())
  try {
    await (await fetch(server.baseUrl)).text()
    await fetch(server.baseUrl)
    expect(server.verify).toThrow("expected delay")
  } finally {
    server.close()
  }
})

test("closing the server releases a pending chunk delay", async () => {
  const script = `
    import { fakeServer } from "./server.ts"
    const reply = { status: 200, chunks: ["start", "end"], chunkDelayMs: 30000 }
    const server = await fakeServer([{ method: "GET", path: "/", reply }], new Map())
    const reader = (await fetch(server.baseUrl)).body.getReader()
    await reader.read()
    server.close()
  `
  const proc = Bun.spawn(["bun", "-e", script], { cwd: import.meta.dir, stderr: "inherit" })
  const timer = setTimeout(() => proc.kill(), 3000)
  try {
    expect(await proc.exited).toBe(0)
  } finally {
    clearTimeout(timer)
  }
})
