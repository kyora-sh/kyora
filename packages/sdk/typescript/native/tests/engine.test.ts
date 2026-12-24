import { expect, test } from "bun:test"
import type { Addon } from "../../src/engine.js"

/** answers each request, but never calls `post`: the messages wait until they are fetched */
class Silent {
  static last: Silent
  waiting: unknown[] = []
  holds: boolean[] = []
  constructor() {
    Silent.last = this
  }
  session() {
    return { start: (call: number) => (this.waiting.push(call, 11, 200, "{}", undefined), null), reading: () => null }
  }
  hold(held: boolean) {
    this.holds.push(held)
  }
  take() {
    return this.waiting.splice(0)
  }
}

test("on Deno a call ends although the addon's call was missed", async () => {
  Object.assign(globalThis, { Deno: {} })
  try {
    const { Engine } = (await import(`${"../../src/engine.js"}?deno`)) as typeof import("../../src/engine.js")
    const engine = new Engine({ Bridge: Silent } as unknown as Addon, {})
    expect(await engine.call("request", {}, { text: true })).toEqual([11, 200, "{}", undefined])
    expect(Silent.last.holds).toEqual([true, false])
  } finally {
    delete (globalThis as { Deno?: unknown }).Deno
  }
})
