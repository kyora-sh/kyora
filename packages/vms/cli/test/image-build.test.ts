import { expect, setDefaultTimeout, test } from "bun:test"
import { rename, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import { build, OUTPUT, probe, REMOTE_DIR } from "./support/builder"
import { tempDir, write } from "./support/fixtures"
import { BUILD, cloud, root, seed, useImages } from "./support/images"

setDefaultTimeout(60_000)
useImages()

const SPEC = {
  name: "platform",
  base: "default",
  apt: ["ffmpeg", "jq"],
  node: "24.11.1",
  pnpm: "10.33.2",
  files: { "/opt/platform/pnpm-lock.yaml": "pnpm-lock.yaml" },
  run: ["cd /opt/platform && pnpm fetch"],
}
async function specFile(raw: unknown = SPEC): Promise<string> {
  await write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
  await write(root, "kyora.image.json", JSON.stringify(raw))
  return join(root, "kyora.image.json")
}

test("a build: the builder boots the base in the region, the builder, spec and files go up, the log streams, the image is pushed with its key, the builder goes", async () => {
  await specFile()
  seed(2)
  const result = await build()
  expect(result.code).toBe(0)
  expect(result.calls).toEqual(["builds", "create", "cat /etc/kyora-image.json", "upload", "stream", "download " + OUTPUT, "push", "destroy"])
  expect(cloud.multipart[0]?.dest).toBe(REMOTE_DIR)
  expect(cloud.created[0]).toMatchObject({ image: "default", region: "eu", network: "registries", egressAllow: ["nodejs.org", "repo.yarnpkg.com"], vcpus: 8, memoryMb: 16384, diskGb: 64, idleSeconds: 0, ttlSeconds: 3600 + 3600, labels: { "image-build": "platform" } })
  expect(cloud.created[0]!.name).toMatch(/^build-platform-[a-z0-9]+$/)

  const { compiled, uploaded, key } = result.staged!
  for (const path of ["kyora-image-build", "lib/imagespec.py", "lib/profiles.py", "lib/chroot-install.sh", ...["apt", "delta", "extras", "kyora", "toolchains"].map((stage) => "lib/stages/" + stage + ".sh")]) {
    const source = path === "kyora-image-build" ? "builder/" + path : (path.endsWith(".py") ? "tools/" : "rootfs/") + path.slice(4)
    expect(uploaded.get(path)).toBe(await Bun.file(join(import.meta.dir, "../../image", source)).text())
  }
  const pnpm = {
    run: [
      "command -v corepack >/dev/null || { echo 'pnpm needs corepack: set node (24 or older bundles it)' >&2; exit 1; }",
      "corepack enable pnpm",
      `corepack install -g pnpm@10.33.2`,
      `test "$(pnpm --version)" = "10.33.2"`,
      "if id sandbox >/dev/null 2>&1; then find /opt/corepack \\( ! -user sandbox -o ! -group sandbox \\) -exec chown -h sandbox:sandbox {} +; fi",
    ].join("\n"),
    user: "root",
  }
  expect(compiled).toMatchObject({ name: "platform", base: "kyora/default", node: "24.11.1", run: [pnpm, "cd /opt/platform && pnpm fetch"] })
  expect(uploaded.get("files.list")).toBe("0 0644 /opt/platform/pnpm-lock.yaml\n")
  expect(uploaded.get("files/0")).toBe("lockfileVersion: '9.0'\n")
  expect(uploaded.get("build.sh")).toContain("--base-ref 'kyora/default'")
  expect(result.commands[1]).toMatchObject({ cmd: ["sudo", "-n", "/bin/bash", `${REMOTE_DIR}/build.sh`], timeoutSeconds: 3600 + 300 })

  expect(result.stderr).toContain("==> spec platform on kyora/default: 8 phases, 2 run steps")
  expect(result.stderr).toContain("[apt] Reading package lists...")
  expect(result.stderr).toContain("[run 2] Progress: resolved 412, reused 0")
  expect(result.stderr).toContain("a line of the driver's own")

  const image = [...cloud.accountImages.values()].at(-1)!
  expect(image).toMatchObject({ name: "platform", region: "eu", specKey: key, base: "default@" + BUILD })
  expect(JSON.parse(result.stdout)).toMatchObject({ ref: "platform@3", name: "platform", version: 3, digest: "sha256:" + image.sha256, region: "eu", sizeBytes: 4 * 1024 ** 2, cached: false, key, base: "default@" + BUILD })
  expect(cloud.destroyed).toEqual([result.sandbox])
})

test("the newest matching version in this region needs no sandbox", async () => {
  await specFile()
  const { key } = await probe()
  seed(1, { specKey: key })
  seed(2, { specKey: key })
  const other = seed(4, { specKey: key, region: "us" })
  const result = await build()
  expect(result.calls).toEqual(["builds"])
  expect(JSON.parse(result.stdout)).toMatchObject({ ref: "platform@2", cached: true, key, region: "eu" })
  cloud.accountImages.delete(other.id)
  const there = await build({ args: ["image", "build", "--region", "us", "--json"] })
  expect(JSON.parse(there.stdout)).toMatchObject({ cached: false, region: "us" })
})

test("without fleet builds the builder's base decides the cache hit", async () => {
  await specFile()
  seed(1, { specKey: (await probe()).key })
  cloud.options.images = []
  const result = await build()
  expect(JSON.parse(result.stdout)).toMatchObject({ ref: "platform@1", cached: true })
  expect(result.calls).toEqual(["builds", "create", "cat /etc/kyora-image.json", "destroy"])
})

test("a changed file is another key, built again", async () => {
  await specFile()
  const { key } = await probe()
  seed(1, { specKey: key })
  await write(root, "pnpm-lock.yaml", "lockfileVersion: '9.1'\n")
  const result = await build()
  expect(JSON.parse(result.stdout).cached).toBe(false)
  expect(result.staged!.key).not.toBe(key)
  expect([...cloud.accountImages.values()].at(-1)!.specKey).toBe(result.staged!.key)
})

test("a failed step returns the builder's reason and destroys the builder without pushing", async () => {
  await specFile()
  const log = JSON.stringify({ t: "t", phase: "run", step: 2, stream: "err", data: "ERR_PNPM_NO_LOCKFILE" }) + "\n" +
    JSON.stringify({ error: { code: "step_failed", message: "run step 2/2 failed (exit 1): ERR_PNPM_NO_LOCKFILE" } }) + "\n"
  const result = await build({ log, code: 1 })
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("step_failed")
  expect(result.stderr).toContain("run step 2/2 failed")
  expect(result.calls).not.toContain("push")
  expect(cloud.destroyed).toEqual([result.sandbox])
})

test("a spec the builder refuses exits 2 and a broken stream fails too", async () => {
  await specFile()
  const refused = await build({ log: JSON.stringify({ error: { code: "invalid_spec", field: "npm", message: "npm packages need node" } }) + "\n", code: 2 })
  expect(refused.code).toBe(2)
  expect(refused.stderr).toContain("invalid_spec")
  const lost = await build({ code: null, log: "started\n" })
  expect(lost.code).toBe(1)
  expect(lost.stderr).toContain("exec_failed")
  expect(cloud.destroyed).toEqual([refused.sandbox, lost.sandbox])
})

test("a push that fails still destroys the builder", async () => {
  await specFile()
  const result = await build({ quota: true })
  expect(result.code).toBe(125)
  expect(result.stderr).toContain("quota_exceeded")
  expect(cloud.destroyed).toEqual([result.sandbox])
})

test("an edit between the check and staging stops the upload", async () => {
  await specFile()
  const result = await build({ beforeStage: () => write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\nedited: after the check\n") })
  expect(result.code).toBe(2)
  expect(result.stderr).toContain("pnpm-lock.yaml changed during the build (its content is not what was checked)")
  expect(result.calls).not.toContain("upload")
  expect(cloud.destroyed).toEqual([result.sandbox])
})

test("a directory swapped for a link to the same bytes or removed stops the upload", async () => {
  const content = 'region = "eu"\n'
  await write(root, "config/app.toml", content)
  await specFile({ ...SPEC, files: { "/opt/app/app.toml": "config/app.toml" } })
  const outside = await tempDir("image-build-outside")
  try {
    await write(outside, "app.toml", content)
    const result = await build({ beforeStage: async () => {
      await rename(join(root, "config"), join(root, "config-moved"))
      await symlink(outside, join(root, "config"))
    } })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("config/app.toml changed during the build (it now leads to")
    expect(result.calls).not.toContain("upload")
    await rm(join(root, "config"))
    await rename(join(root, "config-moved"), join(root, "config"))
    const gone = await build({ beforeStage: () => rm(join(root, "config"), { recursive: true }) })
    expect(gone.code).toBe(2)
    expect(gone.stderr).toContain("(it is gone)")
    expect(gone.calls).not.toContain("upload")
    expect(cloud.destroyed).toEqual([result.sandbox, gone.sandbox])
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

test("a bad spec costs no sandbox or requests", async () => {
  await specFile({ ...SPEC, node: "24" })
  expect((await build()).code).toBe(2)
  expect(cloud.requests).toEqual([])
})

test("the driver is valid bash and builds against the sandbox's own read-only root", async () => {
  await specFile()
  const script = (await probe()).uploaded.get("build.sh")!
  await write(root, "build.sh", script)
  const checked = Bun.spawnSync(["bash", "-n", join(root, "build.sh")], { stderr: "pipe" })
  expect(checked.stderr.toString()).toBe("")
  expect(checked.exitCode).toBe(0)
  expect(script).toContain("if mountpoint -q /run/kyora/image; then\n  image=/run/kyora/image\n")
  expect(script).toContain("elif [[ $(findmnt -no FSTYPE /) == overlay ]]; then")
  expect(script).toContain('mount --bind "$image" "$R/root"')
  expect(script).toContain('mount -o remount,bind,ro "$R/root"')
  expect(script).toContain(`--output ${OUTPUT}`)
  expect(script).toContain("--name 'platform'")
})
