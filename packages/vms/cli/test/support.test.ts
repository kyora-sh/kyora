import { expect, test } from "bun:test"
import { TOKEN } from "./support/fake-vmd"
import { useScenarios } from "./support/scenario"

const scenario = useScenarios()
const ticket = { id: "sup_abc", subject: "Raise my limit", category: "spend_limit", status: "open", createdAt: "2026-10-13T12:00:00Z", messages: [{ authorId: "usr_alice", authorKind: "user", body: "Please raise it", createdAt: "2026-10-13T12:00:00Z" }] }

async function support(answer: (url: URL, method: string) => unknown) {
  const calls: unknown[] = []
  const { kyora } = await scenario({ intercept: async (_, request) => {
    const url = new URL(request.url)
    calls.push([request.method, url.pathname + url.search, request.headers.get("authorization"), request.body ? await request.json() : null])
    return Response.json(answer(url, request.method))
  } })
  const run = async (...args: string[]) => {
    const result = await kyora("support", ...args)
    expect(result.code, result.stderr).toBe(0)
    return result.stdout
  }
  return { calls, run }
}

test("support sends account credentials and JSON to the ticket routes and prints each response", async () => {
  let tickets = [ticket]
  const { calls, run } = await support((url, method) => url.pathname.endsWith("/tickets") && method === "GET" ? { tickets } : { ticket })
  const row = "sup_abc  open  spend_limit  Raise my limit\n"
  expect(await run("new", "--subject", "Hi", "--message", "Hello")).toBe(row)
  expect(await run("ls")).toBe(row)
  expect(await run("show", "sup_abc")).toBe(row + "\nuser (usr_alice), 2026-10-13T12:00:00Z\nPlease raise it\n")
  expect(await run("reply", "sup_abc", "--message", "Details")).toBe(row)
  expect(calls).toEqual([
    ["POST", "/v1/support/tickets", `Bearer ${TOKEN}`, { subject: "Hi", category: "general", message: "Hello" }],
    ["GET", "/v1/support/tickets", `Bearer ${TOKEN}`, null],
    ["GET", "/v1/support/tickets/sup_abc", `Bearer ${TOKEN}`, null],
    ["POST", "/v1/support/tickets/sup_abc/messages", `Bearer ${TOKEN}`, { message: "Details" }],
  ])
  expect(JSON.parse(await run("show", "sup_abc", "--json"))).toEqual({ ticket })
  tickets = []
  expect(await run("ls")).toBe("No support tickets.\n")
})

test("support threads identify deleted authors", async () => {
  const deleted = { ...ticket, messages: [{ ...ticket.messages[0]!, authorId: null }] }
  const { run } = await support(() => ({ ticket: deleted }))
  expect(await run("show", "sup_abc")).toContain("user (deleted user)")
})

test("support show pages through older messages and exposes the cursor in JSON", async () => {
  const messages = Array.from({ length: 101 }, (_, i) => ({ ...ticket.messages[0]!, id: i + 1, body: `Message ${i + 1}` }))
  const urls: string[] = []
  const { run } = await support(url => {
    urls.push(url.pathname + url.search)
    const before = Number(url.searchParams.get("before_message") ?? 102)
    const remaining = messages.filter(message => message.id < before)
    const page = remaining.slice(-50)
    return { ticket: { ...ticket, messages: page, nextMessageBefore: remaining.length > 50 ? page[0]!.id : null } }
  })
  const latest = (await run("show", "sup_abc")).trimEnd().split("\n")
  expect(latest.filter(line => line.startsWith("Message "))).toEqual(messages.slice(51).map(message => message.body))
  expect(latest.at(-1)).toBe("Older messages: kyora support show sup_abc --before 52")
  expect(JSON.parse(await run("show", "sup_abc", "--before", "52", "--json"))).toEqual({ ticket: { ...ticket, messages: messages.slice(1, 51), nextMessageBefore: 2 } })
  expect(await run("show", "sup_abc", "--before", "2")).toBe("sup_abc  open  spend_limit  Raise my limit\n\nuser (usr_alice), 2026-10-13T12:00:00Z\nMessage 1\n")
  expect(urls).toEqual(["/v1/support/tickets/sup_abc", "/v1/support/tickets/sup_abc?before_message=52", "/v1/support/tickets/sup_abc?before_message=2"])
})
