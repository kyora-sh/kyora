import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, readdir, realpath, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tempDir, waitFor } from "../support/fixtures"

setDefaultTimeout(60_000)

const archives = process.env.KYORA_TEST_ARCHIVES && resolve(process.env.KYORA_TEST_ARCHIVES)
const archive = "kyora-x86_64-pc-windows-msvc.zip"
const { version } = await Bun.file(join(import.meta.dir, "../../package.json")).json()

function zip(call: string) {
  const { exitCode, stderr } = Bun.spawnSync(["pwsh", "-NoProfile", "-Command", `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::${call}`])
  if (exitCode !== 0) throw new Error(`${call}: ${stderr}`)
}

// test/update.test.ts has the rest, on systems where a running program can be overwritten
describe.skipIf(!archives || process.platform !== "win32")("kyora update on Windows", () => {
  test("replaces a kyora that runs, and another while that one still does", async () => {
    const root = await realpath(await tempDir("update"))
    const dir = join(root, "bin")
    const program = join(dir, "kyora.exe")
    zip(`ExtractToDirectory('${join(archives!, archive)}', '${dir}')`)
    const first = await Bun.file(program).bytes()
    let release = ""
    let waiting = 0
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 120,
      async fetch(request) {
        const { origin, pathname } = new URL(request.url)
        if (pathname === "/silent") {
          waiting++
          return new Promise<Response>(() => {})
        }
        if (pathname === `/${archive}`) return new Response(Bun.file(release))
        if (pathname === "/SHA256SUMS") return new Response(`${new Bun.CryptoHasher("sha256").update(await Bun.file(release).bytes()).digest("hex")}  ${archive}\n`)
        return Response.json([{ tag_name: "cli-v99.0.0", draft: false, prerelease: false, assets: ["SHA256SUMS", archive].map((name) => ({ name, browser_download_url: `${origin}/${name}` })) }])
      },
    })
    const start = (args: string[], path: string) => Bun.spawn([program, ...args], { env: { ...process.env, KYORA_UPDATE_URL: `${server.url.origin}/${path}` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    /** publishes this kyora with a few bytes more, which tell it from the one before, and updates to it */
    const update = async (name: string) => {
      await mkdir(join(root, name))
      await Bun.write(join(root, name, "kyora.exe"), Buffer.concat([first, Buffer.from(name)]))
      release = join(root, `${name}.zip`)
      zip(`CreateFromDirectory('${join(root, name)}', '${release}')`)
      const child = start(["update"], "releases")
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: `kyora is now 99.0.0 (was ${version})\n`, stderr: "" })
      expect(Buffer.from(await Bun.file(program).bytes()).subarray(first.length).toString()).toBe(name)
    }

    const running: Array<ReturnType<typeof start>> = []
    try {
      for (const name of ["second", "third"]) {
        // runs for as long as the server does not answer
        running.push(start(["update", "--check"], "silent"))
        await waitFor(() => waiting === running.length)
        await update(name)
        expect(running.map((child) => child.exitCode)).toEqual(running.map(() => null))
        expect(await readdir(dir)).toHaveLength(1 + running.length)
      }
      for (const child of running) child.kill()
      await Promise.all(running.map((child) => child.exited))
      await update("fourth")
      // the one that did this update could not delete itself
      expect(await readdir(dir)).toEqual([expect.stringMatching(/^\.kyora-update-old-\d+\.exe$/), "kyora.exe"])
    } finally {
      for (const child of running) child.kill()
      await Promise.all(running.map((child) => child.exited))
      await server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  })
})
