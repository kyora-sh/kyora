import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { startFakeCloud, type FakeCloud } from "./support/fake-cloud"
import { cli, cliCommand, KYORA_ENTRY, platformEnv, tempDir, write } from "./support/fixtures"

setDefaultTimeout(30_000)

const MAX_FILES = 2000
const IN_FLIGHT = 8
let cloud: FakeCloud
let root: string
let notes: string[]

beforeEach(async () => {
  cloud = startFakeCloud()
  root = await tempDir("pages")
  notes = []
})
afterEach(async () => {
  cloud.stop()
  await rm(root, { recursive: true, force: true })
})

async function pages(...args: string[]) {
  const result = await cli(["pages", ...args], { entry: KYORA_ENTRY, cwd: root, env: platformEnv(cloud.url) })
  notes.push(result.stderr)
  if (result.code !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

async function publish(options: { source: string; name?: string; public?: boolean }) {
  return JSON.parse(await pages("publish", options.source, ...(options.name ? ["--name", options.name] : []), ...(options.public ? ["--public"] : []), "--json"))
}

async function removePage(name: string, keep = false) {
  return JSON.parse(await pages("rm", name, ...(keep ? ["--keep-files"] : []), "--json"))
}

const site = async (dir = "site") => {
  await write(root, `${dir}/index.html`, "<h1>report</h1>")
  await write(root, `${dir}/assets/app.js`, "console.log(1)")
  await write(root, `${dir}/assets/style.css`, "h1{}")
  await write(root, `${dir}/shot.png`, "png")
  await write(root, `${dir}/data.bin`, "\0")
  await write(root, `${dir}/.git/HEAD`, "ref: refs/heads/main")
  return join(root, dir)
}
const keys = (prefix = "") => [...cloud.objects.keys()].filter((key) => key.startsWith(prefix)).sort()

describe("pages", () => {
  test("cleanup checks the entire listing before deleting a single file", async () => {
    const { page } = await publish({ source: await site(), name: "report" })
    const calls: string[] = []
    cloud.respond = (request, url) => {
      if (!url.pathname.startsWith("/v1/storage/")) return null
      calls.push(request.method)
      return Response.json({ objects: [{ key: page.prefix + "index.html" }, { key: "other/index.html" }], prefixes: [], cursor: null })
    }
    expect((await removePage("report")).files).toBeNull()
    expect(calls).toEqual(["GET"])
    expect(keys()).toHaveLength(5)
  })

  test("cleanup cannot assume that a malformed listing means no pages", async () => {
    for (const body of [{}, { pages: [{}] }]) {
      cloud.respond = (_, url) => url.pathname === "/v1/pages" ? Response.json(body) : null
      await expect(pages("ls")).rejects.toThrow()
    }
  })

  test("publishing skips environment and local credential files", async () => {
    for (const name of ["index.html", ".env", ".env.local", "src/.npmrc", ".ssh/config", ".well-known/example"]) {
      await write(root, name, "fixture")
    }
    const { page } = await publish({ source: root, name: "site" })
    expect(keys().map((key) => key.slice(6 + page.prefix.length))).toEqual([".well-known/example", "index.html"])
    await expect(publish({ source: join(root, ".env") })).rejects.toThrow("not published")
  })

  test("a directory goes up without .git, each file with its content type, and the page points at it", async () => {
    const dir = await site()
    const result = await publish({ source: dir, name: "report" })
    expect(result.page).toMatchObject({ name: "report", url: "https://report.kyora.page", private: true, bucket: "pages" })
    expect(result.page.prefix).toMatch(/^report\/\d{8}t\d{6}z-[0-9a-f]{8}\/$/)
    expect(result.page.prefix.startsWith("report/")).toBe(true)
    expect(result.files).toBe(5)
    expect(keys().map((key) => key.slice(`pages/${result.page.prefix}`.length))).toEqual(["assets/app.js", "assets/style.css", "data.bin", "index.html", "shot.png"])
    const type = (key: string) => cloud.objects.get(`pages/${result.page.prefix}${key}`)!.type
    expect(type("index.html")).toBe("text/html; charset=utf-8")
    expect(type("assets/app.js")).toBe("text/javascript; charset=utf-8")
    expect(type("assets/style.css")).toBe("text/css; charset=utf-8")
    expect(type("shot.png")).toBe("image/png")
    expect(type("data.bin")).toBe("application/octet-stream")
    expect(cloud.requests).toContain("POST /v1/storage/buckets")
    expect(result.replaced).toBeNull()
  })

  test("publishing to the same name switches the prefix, then deletes the old one", async () => {
    const dir = await site()
    const first = await publish({ source: dir, name: "report", public: true })
    await writeFile(join(dir, "index.html"), "<h1>v2</h1>")
    const second = await publish({ source: dir, name: "report", public: true })
    expect(second.page.prefix).not.toBe(first.page.prefix)
    expect(second.replaced).toEqual({ bucket: "pages", prefix: first.page.prefix, deleted: 5 })
    expect(keys(`pages/${first.page.prefix}`)).toEqual([])
    expect(keys(`pages/${second.page.prefix}`)).toHaveLength(5)
    expect(new TextDecoder().decode(cloud.objects.get(`pages/${second.page.prefix}index.html`)!.data)).toBe("<h1>v2</h1>")
    const create = cloud.requests.lastIndexOf("POST /v1/pages")
    const firstDelete = cloud.requests.findIndex((line) => line.startsWith(`DELETE /v1/storage/buckets/pages/o/${first.page.prefix}`))
    expect(firstDelete).toBeGreaterThan(create)
  })

  test("a prefix the page served that no publish made is kept", async () => {
    cloud.buckets.set("pages", "eu")
    cloud.objects.set("pages/index.html", { data: new Uint8Array(1), type: null })
    cloud.pages.set("report", { name: "report", url: "https://report.kyora.page", private: true, bucket: "pages", prefix: "", spa: false, createdAt: "", updatedAt: "" })
    const result = await publish({ source: await site(), name: "report" })
    expect(result.replaced).toBeNull()
    expect(cloud.objects.has("pages/index.html")).toBe(true)
    expect(notes.join("\n")).toContain("not a prefix kyora publish made")
    cloud.pages.set("report", { ...result.page, prefix: "" })
    expect((await removePage("report")).files).toBeNull()
    expect(cloud.objects.has("pages/index.html")).toBe(true)
  })

  test("files another page serves are never deleted", async () => {
    const dir = await site()
    const first = await publish({ source: dir, name: "one" })
    cloud.pages.set("two", { ...first.page, name: "two", url: "https://two.kyora.page" })
    await publish({ source: dir, name: "one" })
    expect(keys(`pages/${first.page.prefix}`)).toHaveLength(5)
    expect(notes.join("\n")).toContain("a page serves files there")
    expect((await removePage("two")).files).not.toBeNull()
    expect(keys(`pages/${first.page.prefix}`)).toEqual([])
  })

  test("a refused publish deletes its own upload and leaves the page as it was", async () => {
    const dir = await site()
    const first = await publish({ source: dir, name: "report" })
    cloud.pageFailure = { status: 429, error: "limit_reached", message: "you have 20 pages" }
    await expect(publish({ source: dir, name: "report" })).rejects.toThrow("you have 20 pages")
    expect(keys("pages/")).toEqual(keys(`pages/${first.page.prefix}`))
    expect(cloud.pages.get("report")!.prefix).toBe(first.page.prefix)
  })

  test("a switch whose answer was lost keeps its files, whether or not the page points at them yet", async () => {
    const dir = await site()
    const first = await publish({ source: dir, name: "report" })
    cloud.pageLostAnswer = 502
    const second = await publish({ source: dir, name: "report" })
    expect(second.page.prefix).not.toBe(first.page.prefix)
    expect(cloud.pages.get("report")!.prefix).toBe(second.page.prefix)
    expect(keys(`pages/${second.page.prefix}`)).toHaveLength(5)
    expect(keys(`pages/${first.page.prefix}`)).toEqual([])
    cloud.pageLostAnswer = null
    cloud.pageFailure = { status: 500, error: "internal", message: "something broke" }
    await expect(publish({ source: dir, name: "report" })).rejects.toThrow("something broke; the page may still switch")
    expect(keys("pages/report/")).toHaveLength(10)
    expect(cloud.pages.get("report")!.prefix).toBe(second.page.prefix)
  })

  // the third upload fails and those in flight are answered later: a slow client may start one more for each before it stops
  test("a failed upload stops the rest and leaves nothing behind", async () => {
    for (let i = 0; i < 40; i++) await write(root, `many/${i}.txt`, String(i))
    cloud.failPut = 3
    let puts = 0
    const failed = Promise.withResolvers<void>()
    cloud.respond = async (request) => {
      if (request.method !== "PUT") return null
      if (++puts === 3) setTimeout(failed.resolve, 500)
      else if (puts > 3) await failed.promise
      return null
    }
    await expect(publish({ source: join(root, "many"), name: "many" })).rejects.toThrow("the store failed")
    expect(puts).toBeLessThanOrEqual(2 + 2 * IN_FLIGHT)
    expect(keys("pages/")).toEqual([])
    expect(cloud.pages.size).toBe(0)
  })

  for (const change of ["symlink", "growth", "parent", "source"] as const) test("a file changed after listing is refused (" + change + ")", async () => {
    const dir = await site()
    await write(root, "secret.txt", "TOKEN=hunter2")
    await write(root, "elsewhere/app.js", "console.log(1)")
    await write(root, "outside/data.bin", "not yours")
    const key = { symlink: "index.html", growth: "shot.png", parent: "assets/app.js", source: "data.bin" }[change]!
    cloud.respond = async (_, url) => {
      if (url.pathname !== "/v1/pages/report") return null
      delete cloud.respond
      if (change === "symlink") {
        await unlink(join(dir, key))
        await symlink(join(root, "secret.txt"), join(dir, key))
      } else if (change === "growth") {
        await writeFile(join(dir, key), "png and a great deal more")
      } else {
        const path = change === "parent" ? join(dir, "assets") : dir
        await rm(path, { recursive: true })
        await symlink(join(root, change === "parent" ? "elsewhere" : "outside"), path)
      }
      return null
    }
    await expect(publish({ source: dir, name: "report" })).rejects.toThrow("changed while it was being published")
    expect(cloud.requests.filter((line) => line.startsWith("PUT ") && line.endsWith("/" + key))).toEqual([])
    expect(keys()).toEqual([])
  })

  test("without a name: kyora cloud names it from the directory's name, and each such publish is a new page", async () => {
    const dir = await site("Weekly Report")
    const first = await publish({ source: dir })
    expect(cloud.hints).toEqual(["Weekly Report"])
    expect(cloud.requests.filter((line) => line.startsWith("GET /v1/pages/"))).toEqual([])
    expect(first.page.name).toMatch(/^weekly-report-[0-9a-f]{4}$/)
    expect(first.page.prefix).toMatch(/^_\/\d{8}t\d{6}z-[0-9a-f]{8}\/$/)
    const second = await publish({ source: dir })
    expect(second.page.name).not.toBe(first.page.name)
    expect(cloud.pages.get(first.page.name)!.prefix).toBe(first.page.prefix)
    const third = await publish({ source: dir, name: first.page.name })
    expect(third.replaced).toEqual({ bucket: "pages", prefix: first.page.prefix, deleted: 5 })
    expect(cloud.hints.at(-1)).toBeNull()
    cloud.taken.add("mine")
    await expect(publish({ source: dir, name: "mine" })).rejects.toThrow("held by another account")
    expect(keys("pages/mine/")).toEqual([])
  })

  test("a single file goes up with an index.html that redirects to it", async () => {
    await write(root, "out/Report Q3.pdf", "%PDF")
    const { page } = await publish({ source: join(root, "out/Report Q3.pdf") })
    const prefix = "pages/" + page.prefix
    expect(keys().map((key) => [key.slice(prefix.length), cloud.objects.get(key)!.type])).toEqual([["Report Q3.pdf", "application/pdf"], ["index.html", "text/html; charset=utf-8"]])
    expect(new TextDecoder().decode(cloud.objects.get(prefix + "index.html")!.data)).toContain("url=./Report%20Q3.pdf")
    await write(root, "only/index.html", "<p>hi</p>")
    const only = await publish({ source: join(root, "only/index.html") })
    expect(keys("pages/" + only.page.prefix)).toEqual(["pages/" + only.page.prefix + "index.html"])
  })

  test("limits: too many files or bytes fail before anything goes up", async () => {
    const many = join(root, "many")
    await mkdir(many)
    await Promise.all(Array.from({ length: MAX_FILES + 1 }, (_, i) => writeFile(join(many, `${i}.txt`), "")))
    await expect(publish({ source: many, name: "many" })).rejects.toThrow(`more than ${MAX_FILES} files`)
    const big = join(root, "big.bin")
    await writeFile(big, "")
    await truncate(big, 501 * 1000 * 1000)
    await expect(publish({ source: big, name: "big" })).rejects.toThrow("a page takes at most that")
    await expect(publish({ source: join(root, "nothing"), name: "nope" })).rejects.toThrow("no such file or directory")
    expect(cloud.requests.filter((line) => line.startsWith("PUT "))).toEqual([])
  })

  test("a tree may be deeper than the number of files that may be open", async () => {
    await write(root, `deep/${"d/".repeat(300)}index.html`, "<h1>deep</h1>")
    const env = Object.fromEntries(Object.entries(platformEnv(cloud.url)).filter(([, value]) => value !== undefined)) as Record<string, string>
    const command = [...cliCommand(KYORA_ENTRY), "pages", "publish", "deep", "--name", "deep"]
    const child = Bun.spawn(["sh", "-c", 'ulimit -n 200; exec "$@"', "sh", ...command], { cwd: root, env, stdout: "ignore", stderr: "pipe" })
    expect(await new Response(child.stderr).text()).toContain("deep: 1 file,")
    expect(await child.exited).toBe(0)
  })

  test("rm releases the name and deletes its files; --keep-files keeps them", async () => {
    const dir = await site()
    const one = await publish({ source: dir, name: "one" })
    const two = await publish({ source: dir, name: "two" })
    expect(await removePage("one")).toEqual({ name: "one", removed: true, files: { bucket: "pages", prefix: one.page.prefix, deleted: 5 } })
    expect(keys(`pages/${one.page.prefix}`)).toEqual([])
    expect((await removePage("two", true)).files).toBeNull()
    expect(keys(`pages/${two.page.prefix}`)).toHaveLength(5)
    expect(cloud.pages.size).toBe(0)
  })

  test("the commands: publish prints the URL, ls, show, login, and usage errors", async () => {
    const dir = await site()
    expect(await pages("publish", dir, "--name", "report", "--public", "--spa")).toBe("https://report.kyora.page")
    expect(cloud.pages.get("report")).toMatchObject({ private: false, spa: true })
    expect(await pages("ls")).toStartWith("report\tpublic\thttps://report.kyora.page")
    expect(JSON.parse(await pages("login", "report", "--json"))).toEqual({ loginUrl: "https://report.kyora.page/_kyora/login#signed" })
    expect(await pages("show", "report")).toContain("public · spa · pages/report/")
    await expect(pages("publish")).rejects.toThrow("usage:")
    await expect(pages("ls", "--public")).rejects.toThrow("ls does not take --public")
    await expect(pages("publish", dir, "--name", "Not_A_Name")).rejects.toThrow("a page's name is")
    await expect(pages("rm", "report", "extra")).rejects.toThrow("usage: kyora pages rm")
  })
})
