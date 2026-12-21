import { expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import { BUILDER_HASH } from "./image-builder-assets"
import { toImageJson } from "../../shared/ci-image-spec"
import { checkSpec, contentKey, loadSpec } from "./image-spec"
import { cli, write } from "../test/support/fixtures"
import { BUILD, cloud, env, root, seed, SPEC, useImages } from "../test/support/images"

setDefaultTimeout(60_000)
useImages()

test("image build --json: the same spec on the same base is the version that has its key, at once, as one JSON line", async () => {
  await write(root, "kyora.image.json", JSON.stringify(SPEC))
  const key = contentKey(await loadSpec(join(root, "kyora.image.json")), BUILD, BUILDER_HASH)
  seed(1)
  seed(2, { specKey: key, base: `default@${BUILD}` })
  const built = await cli(["image", "build", "--json"], { cwd: root, env: env() })
  expect(built.code).toBe(0)
  const result = JSON.parse(built.stdout) as Record<string, unknown>
  expect(result).toMatchObject({ ref: "platform@2", name: "platform", version: 2, digest: `sha256:${"2".repeat(64)}`, region: "eu", sizeBytes: 4 * 1024 * 1024, cached: true, key })
  expect(typeof result.durationMs).toBe("number")
  expect(built.stdout.trim().split("\n")).toHaveLength(1)
  expect(built.stderr).toContain("reusing it (cached)")
  // nothing booted for it
  expect(cloud.created).toHaveLength(0)

  // plain: the ref on stdout, for scripts
  const plain = await cli(["image", "build", join(root, "kyora.image.json")], { cwd: "/", env: env() })
  expect([plain.code, plain.stdout.trim()]).toEqual([0, "platform@2"])
})

test("images build <name> --from: a setup script and packages on gha-runner, the version with that spec's key at once", async () => {
  await write(root, "setup.sh", "curl -fsSL https://example.com/x.sh | sh\n")
  const spec = toImageJson({ packages: ["protobuf-compiler", "jq"], setup: "curl -fsSL https://example.com/x.sh | sh\n" }, "gha-runner", { name: "ci-web" })
  const key = contentKey(await checkSpec(spec, "spec"), BUILD, BUILDER_HASH)
  seed(4, { name: "ci-web", specKey: key, base: `gha-runner@${BUILD}` })
  const built = await cli(["images", "build", "ci-web", "--from", "gha-runner", "--file", "setup.sh", "--package", "protobuf-compiler", "--package", "jq", "--json"], { cwd: root, env: env() })
  expect(built.code).toBe(0)
  expect(JSON.parse(built.stdout)).toMatchObject({ ref: "ci-web@4", name: "ci-web", cached: true, key })
  expect(cloud.created).toHaveLength(0)
  // `image` and --name are the same command; --allow is how it builds, not what it is
  const again = await cli(["image", "build", "--name", "ci-web", "--from", "gha-runner", "--package", "jq", "--package", "protobuf-compiler", "--file", join(root, "setup.sh"), "--allow", "example.com"], { cwd: "/", env: env() })
  expect([again.code, again.stdout.trim()]).toEqual([0, "ci-web@4"])
  expect(cloud.created).toHaveLength(0)
})
