import { describe, expect, test } from "bun:test"
import { rangedSize } from "./ranged"

const WINDOW = 64 * 1024

describe("rangedSize", () => {
  const response = (headers: Record<string, string>) => new Response(null, { headers })
  test("only a byte-range offer for more than one window counts", () => {
    expect(rangedSize(response({ "accept-ranges": "bytes", "content-length": String(3 * WINDOW) }), WINDOW)).toBe(3 * WINDOW)
    expect(rangedSize(response({ "accept-ranges": "none, Bytes", "content-length": String(WINDOW + 1) }), WINDOW)).toBe(WINDOW + 1)
    expect(rangedSize(response({ "accept-ranges": "bytes", "content-length": String(WINDOW) }), WINDOW)).toBeNull()
    expect(rangedSize(response({ "accept-ranges": "none", "content-length": String(3 * WINDOW) }), WINDOW)).toBeNull()
    expect(rangedSize(response({ "content-length": String(3 * WINDOW) }), WINDOW)).toBeNull()
    expect(rangedSize(response({ "accept-ranges": "bytes" }), WINDOW)).toBeNull()
    expect(rangedSize(response({ "accept-ranges": "bytes", "content-length": String(3 * WINDOW), "content-encoding": "gzip" }), WINDOW)).toBeNull()
  })
})
