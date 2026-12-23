import { Kyora, isKyoraError } from "@kyora-sh/sdk"

// made at startup from the worker's variables, and shared by every request
const kyora = new Kyora()

interface Context {
  waitUntil(work: Promise<unknown>): void
}

const routes: Record<string, (request: Request, url: URL, context: Context) => Promise<Response>> = {
  async "/run"(request, url, context) {
    const seen: string[] = []
    const run = kyora.exec.run("sb_a", { cmd: [url.searchParams.get("cmd")!], key: url.searchParams.get("cmd")! }, {
      onOutput: async (_, chunk) => {
        await new Promise((resolve) => setTimeout(resolve, 1))
        seen.push(new TextDecoder().decode(chunk))
      },
      ...(url.searchParams.has("cancel") ? { signal: request.signal } : {}),
    })
    if (url.searchParams.has("cancel")) context.waitUntil(run)
    const result = await run
    return Response.json({ exitCode: result.exitCode, stdout: new TextDecoder().decode(result.stdout), seen })
  },
  async "/get"() {
    return new Response(await kyora.storage.objects.getStream("demo", "key"))
  },
  async "/byob"() {
    const reader = (await kyora.storage.objects.getStream("demo", "key")).getReader({ mode: "byob" })
    let size = 0
    let sum = 0
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(1000))
      if (done) break
      size += value.length
      for (const byte of value) sum += byte
    }
    await reader.closed
    return Response.json({ size, sum })
  },
  async "/upload"(request) {
    return Response.json(await kyora.files.uploadTar("sb_a", request.body!))
  },
  async "/abort"(_, url) {
    const reason = { mine: true }
    const controller = new AbortController()
    const options = { signal: controller.signal, retry: false } as const
    const work = {
      headers: () => kyora.me(options),
      body: async () => new Response(await kyora.storage.objects.getStream("demo", "stall", options)).bytes(),
      exec: () => kyora.exec.run("sb_a", { cmd: ["wait-abort"], key: "wait-abort" }, options),
    }[url.searchParams.get("in")!]!
    setTimeout(() => controller.abort(reason), 100)
    const error = await work().then(() => "nothing", (error: unknown) => error)
    return Response.json({ same: error === reason, text: String(error) })
  },
}

export default {
  async fetch(request: Request, _env: unknown, context: Context): Promise<Response> {
    const url = new URL(request.url)
    try {
      return await routes[url.pathname]!(request, url, context)
    } catch (error) {
      return Response.json({ error: String(error), code: isKyoraError(error) ? error.code : null }, { status: 500 })
    }
  },
}
