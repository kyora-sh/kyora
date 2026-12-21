import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { redact, validate } from "./mcp"
import { Tail } from "./mcp-tools"
import { TOKEN } from "../test/support/fake-vmd"
import { tempDir } from "../test/support/fixtures"

let root: string
beforeAll(async () => { root = await tempDir("mcp") })
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

describe("kyora mcp: the protocol", () => {
  test("redact, validate and Tail", () => {
    expect(redact(`a ${TOKEN} b`, [TOKEN])).toBe("a [redacted] b")
    expect(redact("x kyora_abcdefghijklmnop kvms_abcdefghijklmnop y", [])).toBe("x kyora_[redacted] kvms_[redacted] y")
    expect(redact("kyora_vms is a word", [null, undefined, ""])).toBe("kyora_vms is a word")
    expect(validate({ type: "object", properties: { a: { type: "array", items: { type: "string" }, maxItems: 1 } } }, { a: ["x", "y"] })).toBe("a takes at most 1 items")
    expect(validate({ type: "object" }, [])).toBe("arguments must be an object")
    const tail = new Tail(4)
    for (const piece of ["ab", "cd", "ef", "gh", "ij"]) tail.push(piece)
    expect([tail.text(), tail.total, tail.truncated]).toEqual(["ghij", 10, true])
    const utf = new Tail(4)
    utf.push("xxé€")
    // a character cut at the start is dropped, not shown broken
    expect(utf.text()).toBe("€")
    // a token the cut would split is redacted whole first
    const split = new Tail(20, (text) => redact(text, [TOKEN]))
    split.push(`${"a".repeat(100)}${TOKEN}`)
    split.push("b".repeat(10))
    expect(split.text()).toBe("[redacted]bbbbbbbbbb")
    for (let i = 0; i < 40; i++) split.push("c".repeat(30))
    split.push(TOKEN.slice(0, 20))
    split.push(`${TOKEN.slice(20)}d`)
    expect(split.text()).not.toContain(TOKEN.slice(-12))
  })
})

describe("kyora mcp: the process", () => {
  test("after guardStdout, console output and process.stdout.write go to stderr, redacted", async () => {
    const script = `import { guardStdout, redact } from ${JSON.stringify(join(import.meta.dir, "mcp.ts"))}
const { send, flush } = guardStdout((text) => redact(text, []))
console.log("noise")
console.info("info")
process.stdout.write("more noise\\n")
console.error("leak kyora_abcdefghijklmnopqrstuvwxyz")
process.stderr.write("note kvms_abcd")
process.stderr.write("efghijklmnopqrstuvwxyz\\n")
console.table([{ token: "kysk_abcdefghijklmnopqrstuvwxyz" }])
console.count("calls")
console.assert(false, "kys_abcdefghijklmnopqrstuvwxyz")
console.write("raw kyora_abcdefghijklmnopqrstuvwxyz\\n")
process.stderr.write("x".repeat(70000) + "kyora_")
process.stderr.write("abcdefghijklmnopqrstuvwxyz and more")
process.stderr.write(" of that line\\nnext line\\n")
process.stderr.write("last")
await send('{"jsonrpc":"2.0","id":1,"result":{}}\\n')
flush()`
    const file = join(root, "guard.ts")
    await Bun.write(file, script)
    const proc = Bun.spawnSync({ cmd: [process.execPath, "--no-env-file", file], stdout: "pipe", stderr: "pipe" })
    expect(proc.stdout.toString()).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n')
    const stderr = proc.stderr.toString()
    expect(stderr.startsWith("noise\ninfo\nmore noise\nleak kyora_[redacted]\nnote kvms_[redacted]\n")).toBe(true)
    expect(stderr).toContain("kysk_[redacted]")
    expect(stderr).toContain("calls: 1")
    expect(stderr).toContain("kys_[redacted]")
    expect(stderr).toContain("raw kyora_[redacted]")
    expect(stderr).toContain("(a line over 64 KB was left out)")
    expect(stderr).not.toContain("xxxxxxxxxx")
    expect(stderr).not.toContain("abcdefghijklmnopqrstuvwxyz")
    expect(stderr).not.toContain("of that line")
    expect(stderr).toContain("next line\n")
    expect(stderr.endsWith("last")).toBe(true)
    expect(stderr).not.toMatch(/(kyora|kvms|kysk|kys)_abcdefghijkl/)
  })
})
