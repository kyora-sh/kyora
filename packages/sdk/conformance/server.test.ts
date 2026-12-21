import { expect, test } from "bun:test"
import { checkTarHeaders } from "./server.js"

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
