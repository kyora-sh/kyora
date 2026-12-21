import type { FakeVmd } from "./fake-vmd"

export function refuseListings(vmd: FakeVmd, after = 0, refusal = { status: 409, error: "hibernated", message: "the sandbox is asleep" }) {
  const calls: string[] = []
  const handle = vmd.tty.handle
  vmd.tty.handle = (request, server, sandbox, rest) => {
    if (rest !== "/tty/sessions" || request.method !== "GET") return handle(request, server, sandbox, rest)
    calls.push(new URL(request.url).search)
    if (calls.length <= after) return handle(request, server, sandbox, rest)
    return Response.json({ error: refusal.error, message: refusal.message }, { status: refusal.status })
  }
  return calls
}
