// a test file for vitest and jest, which hold their own things in front of `fetch`; notes who answered each call in OUT
const { ENGINE, BASE, OUT, RUNNER } = process.env
const tool = RUNNER === "jest" ? (await import("@jest/globals")).jest : (await import("vitest")).vi
const { appendFileSync } = await import("node:fs")
const { Kyora } = await import(`../${ENGINE}.mjs`)
const make = () => new Kyora({ baseUrl: BASE, token: "a-token-for-tests", retry: false })
const asked = (kyora) => kyora.health().then((answer) => answer.from, (error) => error.code)
const note = (what, how) => appendFileSync(OUT, `${what}: ${how}\n`)
const double = async () => Response.json({ from: "a double" })
const turns = async () => { for (let i = 0; i < 50; i++) await new Promise((after) => process.getBuiltinModule("node:timers").setImmediate(after)) }

test("nothing in front", async () => note("nothing", await asked(make())))

test("a stub for fetch", async () => {
  const real = globalThis.fetch
  globalThis.fetch = tool.fn(double)
  note("a stub", await asked(make()))
  globalThis.fetch = real
  const spy = tool.spyOn(globalThis, "fetch").mockImplementation(double)
  note("a spy", await asked(make()))
  spy.mockRestore()
  note("a spy that is gone", await asked(make()))
})

for (const version of (process.env.MSW ?? "").split(",").filter(Boolean)) test(version, async () => {
  const { http, HttpResponse } = await import(version)
  const { setupServer } = await import(`${version}/node`)
  const before = make()
  const server = setupServer(http.get(/health/, () => HttpResponse.json({ from: "a double" })))
  server.listen({ onUnhandledRequest: "error" })
  note(`${version}, a client from before`, await asked(before))
  note(version, await asked(make()))
  server.close()
  note(`${version} closed`, await asked(make()))
})

// the last one: on Node 22, msw 3 lets requests through after a call that was aborted under fake timers
test("fake timers, before the client and after", async () => {
  const before = make()
  tool.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], doNotFake: ["nextTick", "setImmediate", "queueMicrotask", "performance"] })
  for (const [what, kyora] of [["after", before], ["before", make()]]) {
    const call = kyora.me().then(() => "an answer", (error) => error.code)
    await turns()
    tool.advanceTimersByTime(31_000)
    note(`fake timers ${what}`, await call)
  }
  tool.useRealTimers()
  note("real timers", await asked(before))
})
