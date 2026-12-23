import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
// @ts-expect-error workerd has no types
import workerd, { compatibilityDate } from "workerd"

export interface WorkerdOptions {
  /** compatibility flags, on top of the newest compatibility date */
  flags?: string[]
  /** the worker's variables */
  env?: Record<string, string>
  /** take the SDK from dist through its package.json, as an install does; default: from src */
  built?: boolean
}

/** the first line workerd writes once its socket listens */
async function listening(stream: ReadableStream<Uint8Array>): Promise<{ port: number }> {
  const decoder = new TextDecoder()
  let text = ""
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true })
    if (text.includes("\n")) return JSON.parse(text)
  }
  throw new Error("workerd ended before it listened")
}

/** starts a worker in workerd, bundled the way wrangler does */
export async function startWorkerd(entry: string, options: WorkerdOptions = {}) {
  const root = join(import.meta.dir, "..")
  const bundle = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*"],
    tsconfig: join(root, options.built ? "tsconfig.build.json" : "tsconfig.json"),
  })
  const dir = await mkdtemp(join(tmpdir(), "kyora-workerd-"))
  const list = (items: string[]) => `[${items.join(", ")}]`
  await writeFile(join(dir, "worker.js"), await bundle.outputs[0]!.text())
  await writeFile(join(dir, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "${compatibilityDate}",
      compatibilityFlags = ${list((options.flags ?? []).map((flag) => JSON.stringify(flag)))},
      bindings = ${list(Object.keys(options.env ?? {}).map((name) => `(name = "${name}", fromEnvironment = "${name}")`))},
    )),
    (name = "internet", network = (allow = ["public", "private"])),
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],
);
`)
  const child = Bun.spawn([workerd, "serve", "--control-fd=1", join(dir, "config.capnp")], {
    env: { ...process.env, ...options.env }, stdout: "pipe", stderr: "inherit",
  })
  const stop = async () => {
    child.kill()
    await child.exited
  }
  try {
    const { port } = await listening(child.stdout)
    return { url: `http://127.0.0.1:${port}`, stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    await rm(dir, { recursive: true })
  }
}
