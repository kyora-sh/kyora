/**
 * client-side cost of the kyora CLI against the in-process fake platform on loopback: startup, long exec
 * output, stdin, and push and pull of a 1 GiB tree. wall time, cpu
 * (user+sys) and peak rss (VmHWM sampled every 10 ms, linux only) of the CLI process only, per runtime. median and min/max over --n runs.
 *
 *   bun test/bench/measure-cli.ts [--n 5] [--runtimes bun,node] [--size-mb 1024]
 */
import { randomBytes } from "node:crypto"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { startFakePlatform, TOKEN } from "../support/fake-vmd"

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { n: { type: "string", default: "5" }, runtimes: { type: "string", default: "bun,node" }, "size-mb": { type: "string", default: "1024" } },
})
const N = Number(values.n)
const sizeMb = Number(values["size-mb"])
const root = join(import.meta.dir, "..", "..")
const MiB = 1024 * 1024

const runtimes: Record<string, string[]> = {
  bun: [process.execPath, "--no-env-file", join(root, "src", "kyora.ts")],
  node: ["node", join(root, "dist", "kyora.js")],
  "bun-dist": [process.execPath, "--no-env-file", join(root, "dist", "kyora.js")],
}
if (process.env.KYORA_NATIVE) runtimes.native = [process.env.KYORA_NATIVE]

interface Sample { ms: number; cpuMs: number; rssMb: number; code: number; out: number }

/** one CLI run: wall, cpu and max rss from the child's rusage; stdout is counted, not kept */
async function run(cmd: string[], args: string[], env: Record<string, string>, stdin?: Uint8Array): Promise<Sample> {
  const start = performance.now()
  const proc = Bun.spawn({ cmd: [...cmd, ...args], env, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" })
  let out = 0
  let hwm = 0
  const sampler = setInterval(() => {
    try {
      const m = /VmHWM:\s+(\d+)/.exec(require("node:fs").readFileSync(`/proc/${proc.pid}/status`, "utf8"))
      if (m) hwm = Math.max(hwm, Number(m[1]))
    } catch {}
  }, 10)
  const reading = (async () => { for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) out += chunk.length })()
  const err = new Response(proc.stderr).text()
  const code = await proc.exited
  clearInterval(sampler)
  await reading
  const ms = performance.now() - start
  const usage = proc.resourceUsage()!
  const cpuMs = Number(usage.cpuTime.user + usage.cpuTime.system) / 1000
  if (code !== 0) console.error(`  exit ${code}: ${(await err).slice(-400)}`)
  return { ms, cpuMs, rssMb: hwm / 1024, code, out }
}

function stats(xs: number[]): string {
  const s = [...xs].sort((a, b) => a - b)
  return `${s[Math.floor(s.length / 2)]!.toFixed(0)} [${s[0]!.toFixed(0)}-${s[s.length - 1]!.toFixed(0)}]`
}

const rows: string[] = ["| case | runtime | wall ms | cpu ms | peak rss MB | MB/s (median) |", "|---|---|---:|---:|---:|---:|"]
function row(name: string, rt: string, samples: Sample[], bytes = 0): void {
  const med = [...samples.map((s) => s.ms)].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!
  const rate = bytes ? (bytes / MiB / (med / 1000)).toFixed(0) : ""
  const line = `| ${name} | ${rt} | ${stats(samples.map((s) => s.ms))} | ${stats(samples.map((s) => s.cpuMs))} | ${stats(samples.map((s) => s.rssMb))} | ${rate} |`
  rows.push(line)
  console.log(line)
}

/** a tree of ~sizeMb: 40% random binaries, 60% repetitive text, files of 4 KiB to 8 MiB */
async function buildTree(dir: string): Promise<number> {
  await rm(dir, { recursive: true, force: true })
  let total = 0
  let i = 0
  const text = Buffer.from("export function handler(event) { return { status: 200, body: JSON.stringify(event) } }\n".repeat(100000))
  while (total < sizeMb * MiB) {
    const size = [4096, 65536, 1 * MiB, 8 * MiB][i % 4]!
    const sub = join(dir, `d${i % 37}`, `e${i % 11}`)
    await mkdir(sub, { recursive: true })
    await writeFile(join(sub, `f${i}.bin`), i % 5 < 2 ? randomBytes(size) : text.subarray(0, size))
    total += size
    i++
  }
  return total
}

const cloud = await startFakePlatform()
const home = join(tmpdir(), `kyora-measure-home-${process.pid}`)
await mkdir(home, { recursive: true })
const env: Record<string, string> = { PATH: process.env.PATH!, HOME: home, KYORA_VMS_URL: cloud.url, KYORA_TOKEN: TOKEN, BROWSER: "none", NO_COLOR: "1" }
const work = join(tmpdir(), `kyora-measure-${process.pid}`)
await mkdir(work, { recursive: true })
const tree = join(work, "tree")
const treeBytes = await buildTree(tree)
console.log(`tree ${(treeBytes / MiB).toFixed(0)} MiB, fake platform at ${cloud.url}, n=${N}`)

const create = async (cmd: string[]) => {
  const proc = Bun.spawn({ cmd: [...cmd, "vms", "create"], env, stdout: "pipe", stderr: "pipe" })
  const id = (await new Response(proc.stdout).text()).trim().split("\n").pop()!
  await proc.exited
  return id
}

for (const rt of values.runtimes!.split(",")) {
  const cmd = runtimes[rt]
  if (!cmd) throw new Error(`no runtime ${rt}`)
  const id = await create(cmd)
  const each = async (name: string, args: string[], bytes = 0, stdin?: Uint8Array, before?: () => Promise<void>) => {
    const samples: Sample[] = []
    for (let k = 0; k < N; k++) {
      if (before) await before()
      samples.push(await run(cmd, args, env, stdin))
    }
    row(name, rt, samples, bytes)
  }
  await each("--version", ["--version"])
  await each("vms ls", ["vms", "ls"])
  await each("exec 256 MiB base64 output", ["vms", "exec", id, "--", "sh", "-c", "head -c 201326592 /dev/urandom | base64 -w 0"], 256 * MiB)
  await each("exec 10M short lines (seq)", ["vms", "exec", id, "--", "seq", "1", "10000000"], 78888897)
  await each("exec 64 MiB stdin echo (cat)", ["vms", "exec", id, "--", "cat"], 64 * MiB, randomBytes(64 * MiB))
  await each(`push ${(treeBytes / MiB).toFixed(0)} MiB tree`, ["vms", "push", id, tree, "--no-git", "--dest", "/work/tree"], treeBytes)
  const pulled = join(work, "pulled")
  await each(`pull ${(treeBytes / MiB).toFixed(0)} MiB tree`, ["vms", "pull", id, "/work/tree", "--to", pulled], treeBytes, undefined, () => rm(pulled, { recursive: true, force: true }))
}
console.log("\n" + rows.join("\n"))
await cloud.stop()
await rm(work, { recursive: true, force: true })
await rm(home, { recursive: true, force: true })
process.exit(0)
