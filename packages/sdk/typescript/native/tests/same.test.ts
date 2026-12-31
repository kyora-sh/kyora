import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { called, cleared, prepare, run } from "./programs.js"
import { cases } from "./same.mjs"
import { isFetched, serve, type Asked, type Reply } from "./server.js"

const runtimes = (process.env.KYORA_TEST_RUNTIMES ?? "node,bun").split(",")
type Case = [replies: Reply[], run: unknown, differs?: string]
const table = Object.entries(cases as unknown as Record<string, Case>)
let folder: string

beforeAll(async () => {
  folder = await prepare()
})
afterAll(() => cleared(folder))

/** what `fetch` adds, or writes in its own way */
const OWN = /^(accept|accept-encoding|accept-language|connection|content-length|host|sec-fetch-mode|transfer-encoding|pragma|cache-control)$/
/** the server gives a call its answers in turn, and notes what it was asked */
async function start() {
  const asked = new Map<string, Asked[]>()
  const server = await serve({
    answer(one) {
      const [, way = ""] = one.url.pathname.split("/")
      const all = asked.get(way) ?? []
      asked.set(way, [...all, one])
      const replies = table[parseInt(way)]![1][0]
      return replies[Math.min(all.length, replies.length - 1)]!
    },
  })
  const requests = (way: string, differs: string) => (asked.get(way) ?? []).map(({ method, url, headers, body }) => {
    const sent = Object.fromEntries([...headers].filter(([name]) => !OWN.test(name)).sort())
    if (differs.includes("key") && sent["idempotency-key"]) sent["idempotency-key"] = "some key"
    const words = Buffer.from(body.subarray(0, 300)).toString().replace(differs.includes("key") ? /"key":"[^"]*"/ : /$^/, '"key":"some key"')
    return { method, path: url.pathname.slice(way.length + 1), query: [...url.searchParams].sort(), headers: sent, body: words, size: differs.includes("key") ? 0 : body.length }
  })
  return { ...server, asked, requests }
}

/** without what is known to differ */
function alike(seen: any, differs: string): unknown {
  let text = JSON.stringify(seen).replace(/\/\d+-(pure|native)\b/g, "/way")
  if (differs.includes("token")) text = text.replaceAll("a-token-for-tests", "[token]")
  const one = JSON.parse(differs.includes("key") ? text.replace(/"key":"sdk-[^"]*"/g, '"key":"some key"') : text)
  const { error } = one
  if (error && /words|cause|archive/.test(differs)) error.cause = Boolean(error.cause)
  if (error && /words|edge/.test(differs)) error.message = error.message.replace(/\([^]*\)/, "")
  if (error && differs.includes("archive")) error.message = error.message.replace(/: [^]*/, "")
  if (error && differs.includes("type")) error.message = "of its own"
  return one
}

describe.each(runtimes)("%s", (runtime) => {
  test("a caller sees the same, and so does the server", async () => {
    const server = await start()
    const { stdout, stderr, code } = await run(runtime, folder, ["same.mjs"], { BASE: server.url }, 60_000)
    server.close()
    expect({ stderr, code }).toEqual({ stderr: "", code: 0 })
    const seen = JSON.parse(stdout)
    const wrong: unknown[] = []
    table.forEach(([name, [replies, , differs = ""]], index) => {
      if (differs === "unread" || differs === "status") {
        const { code, status, retryable } = seen[name].native.error
        const once = server.requests(`${index}-native`, "").length
        const told = replies[0]!.status
        return void (Bun.deepEquals([code, status, retryable, once], differs === "unread" ? ["bad_response", told, false, 1] : [`http_${told}`, told, true, 3]) || wrong.push({ name, native: seen[name].native, once }))
      }
      if (/^(left )?by /.test(differs)) {
        const ways = ["by", ...(server.asked.get(`${index}-native`) ?? []).map((one) => (isFetched(one) ? "fetch" : "addon"))].join(" ")
        for (const { error } of [seen[name].pure, seen[name].native]) delete error?.asker
        const right = differs.startsWith("left") ? differs === `left ${ways}: ${seen[name].native.error?.code}` : ways === differs && Bun.deepEquals(alike(seen[name].native, ""), alike(seen[name].pure, ""))
        return void (right || wrong.push({ name, ways, ...seen[name] }))
      }
      const [pure, native] = ["pure", "native"].map((engine) => {
        const requests = server.requests(`${index}-${engine}`, differs).slice(differs === "twice" && engine === "native" ? 1 : 0)
        const one = alike(seen[name][engine], differs) as { error?: { asker?: boolean } }
        // Bun has no such lines in many stacks, and one more on the addon is fine
        if (called(runtime).startsWith("bun") || differs === "reason" || seen[name].pure.error?.asker !== true) delete one.error?.asker
        const some = differs.includes("parts") || (differs.includes("again") && !called(runtime).startsWith("node"))
        return { ...one, requests: some ? requests.length > 1 : differs === "edge" ? requests.slice(0, 1) : requests }
      })
      if (!Bun.deepEquals(pure, native)) wrong.push({ name, pure, native })
      const fetched = (server.asked.get(`${index}-native`) ?? []).filter(isFetched).length > 0
      if (fetched !== (/pure|twice/.test(differs) && server.asked.has(`${index}-native`))) wrong.push({ name, fetched })
    })
    if (process.env.KYORA_TEST_SHOW) await Bun.write(process.env.KYORA_TEST_SHOW, JSON.stringify(wrong, null, 1))
    expect(wrong).toEqual([])
  }, 80_000)
})
