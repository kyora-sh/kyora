import { answer } from "./calls.js"

const inspect = await import("node:util").then((util) => util.inspect, () => String)

export default {
  async fetch(request: Request): Promise<Response> {
    return new Response(await answer(await request.text(), inspect))
  },
}
