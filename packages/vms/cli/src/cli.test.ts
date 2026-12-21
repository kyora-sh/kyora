import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { lstat, mkdir, readdir, readlink, stat, symlink } from "node:fs/promises"
import { join } from "node:path"
import { headerBlocks, END_OF_ARCHIVE, padding, type TarHeader } from "./tar"
import { env, root, useCli, vmd } from "../test/support/cli"
import { cli, makeRepo } from "../test/support/fixtures"

setDefaultTimeout(30_000)
useCli()

describe("kyora vms run", () => {
  test("refuses every entry of a hostile download that would land outside --to", async () => {
    const repo = await makeRepo(root)
    const outside = join(root, "outside")
    await mkdir(outside)
    const to = join(root, "dest", "to")
    await mkdir(to, { recursive: true })
    await symlink(outside, join(to, "planted"))

    vmd.options.download = () => new Response(hostileTar(), { headers: { "content-type": "application/x-tar" } })
    const result = await cli(["run", "--out", "target", "--to", to, "--", "true"], { cwd: repo, env: env() })

    expect(result.code).toBe(125)
    expect(result.stderr).toContain("refused 6 unsafe entries")
    expect(await Bun.file(join(to, "ok.txt")).text()).toBe("fine")
    expect((await stat(join(to, "ok.txt"))).mode & 0o7777).toBe(0o755)
    expect(await readlink(join(to, "inner"))).toBe("ok.txt")
    expect(await readdir(outside)).toEqual([])
    expect((await readdir(join(root, "dest"))).sort()).toEqual(["to"])
    expect(await Bun.file(join(root, "escape.txt")).exists()).toBe(false)
    expect(await lstat(join(to, "evil")).catch(() => null)).toBeNull()
    expect(await lstat(join(to, "abs-link")).catch(() => null)).toBeNull()
    expect(vmd.destroyed).toHaveLength(1)
  })
})

/** the archive a compromised guest could send back */
function hostileTar(): Blob {
  const entries: { header: TarHeader; data?: string }[] = [
    { header: { name: "../escape.txt", type: "file", mode: 0o644, size: 4, mtime: 0 }, data: "evil" },
    { header: { name: "/abs.txt", type: "file", mode: 0o644, size: 4, mtime: 0 }, data: "evil" },
    { header: { name: "evil", type: "symlink", linkname: "../../outside", mode: 0o777, size: 0, mtime: 0 } },
    { header: { name: "abs-link", type: "symlink", linkname: "/etc", mode: 0o777, size: 0, mtime: 0 } },
    { header: { name: "planted/pwned.txt", type: "file", mode: 0o644, size: 4, mtime: 0 }, data: "evil" },
    { header: { name: "hard", type: "hardlink", linkname: "../outside/x", mode: 0o644, size: 0, mtime: 0 } },
    { header: { name: "ok.txt", type: "file", mode: 0o4755, size: 4, mtime: 0 }, data: "fine" },
    { header: { name: "inner", type: "symlink", linkname: "ok.txt", mode: 0o777, size: 0, mtime: 0 } },
  ]
  const parts: BlobPart[] = []
  for (const { header, data } of entries) {
    parts.push(...headerBlocks(header))
    if (data) parts.push(new TextEncoder().encode(data), padding(data.length))
  }
  parts.push(END_OF_ARCHIVE)
  return new Blob(parts)
}
