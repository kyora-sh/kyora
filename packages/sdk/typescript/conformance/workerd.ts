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

/** the ports workerd writes once its sockets listen, a line each */
async function listening(stream: ReadableStream<Uint8Array>): Promise<{ http: number; inspector: number }> {
  const decoder = new TextDecoder()
  let text = ""
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true })
    const ports = Object.fromEntries(text.split("\n").slice(0, -1).map((line) => JSON.parse(line)).map(({ event, port }) => [event, port]))
    if (ports.listen && ports["listen-inspector"]) return { http: ports.listen, inspector: ports["listen-inspector"] }
  }
  throw new Error("workerd ended before it listened")
}

/** starts a worker in workerd, bundled the way wrangler does */
export async function startWorkerd(entry: string, options: WorkerdOptions = {}) {
  // Bun.build in the Bun this repository pins takes no other tsconfig, and tsconfig.json leads to src
  const bundle = Bun.spawnSync([
    process.execPath, "build", entry, "--target=browser", "--conditions=workerd", "--conditions=worker", "--conditions=browser",
    "--external=node:*", `--tsconfig-override=${options.built ? "tsconfig.build.json" : "tsconfig.json"}`,
  ], { cwd: join(import.meta.dir, "..") })
  if (!bundle.success) throw new Error(`bundling ${entry} failed: ${bundle.stderr}`)
  const dir = await mkdtemp(join(tmpdir(), "kyora-workerd-"))
  const list = (items: string[]) => `[${items.join(", ")}]`
  await writeFile(join(dir, "worker.js"), bundle.stdout)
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
  const child = Bun.spawn([workerd, "serve", "--control-fd=1", "--inspector-addr=127.0.0.1:0", join(dir, "config.capnp")], {
    env: { ...process.env, ...options.env }, stdout: "pipe", stderr: "inherit",
  })
  const stop = async () => {
    child.kill()
    await child.exited
  }
  try {
    const { http, inspector } = await listening(child.stdout)
    return { url: `http://127.0.0.1:${http}`, inspector: `ws://127.0.0.1:${inspector}/main`, stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    await rm(dir, { recursive: true })
  }
}
