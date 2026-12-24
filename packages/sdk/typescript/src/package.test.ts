import { $ } from "bun"
import { expect, test } from "bun:test"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")

test("the package has neither the addon nor what loads it", async () => {
  const { exports, dependencies, optionalDependencies } = await Bun.file(resolve(root, "package.json")).json()
  expect({ exports, dependencies, optionalDependencies }).toEqual({
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" }, "./openapi.yaml": "./openapi.yaml" },
    dependencies: undefined,
    optionalDependencies: undefined,
  })
  const packed = await $`bun pm pack --dry-run --ignore-scripts`.cwd(root).text()
  const files = [...packed.matchAll(/^packed \S+ (.+)$/gm)].map(([, file]) => file!)
  expect(files).toContain("package.json")
  expect(files.filter((file) => !file.startsWith("dist/")).sort()).toEqual(["LICENSE", "NOTICE", "README.md", "openapi.yaml", "package.json"])
  const built = await $`bun x tsc -p tsconfig.build.json --listFilesOnly`.cwd(root).text()
  const sources = built.split("\n").filter((file) => file.startsWith(root) && !file.includes("node_modules"))
  expect(sources).toContain(resolve(root, "src/index.ts"))
  expect(sources.filter((file) => /addon|engine|native|plain|problems/.test(file.slice(root.length)))).toEqual([])
}, 60_000)

test("a bundle of the entry knows nothing of the addon", async () => {
  const bundled = async (entry: string) => {
    const { outputs } = await Bun.build({ entrypoints: [resolve(root, "src", entry)], sourcemap: "external" })
    const [code, map] = ["entry-point", "sourcemap"].map((kind) => outputs.find((output) => output.kind === kind)!)
    const { sources } = (await map!.json()) as { sources: string[] }
    return { files: sources.map((file) => file.replace(/.*\//, "")), code: await code!.text() }
  }
  const files = ["addon.ts", "engine.ts", "native.ts", "plain.ts", "problems.ts"]
  const words = /getBuiltinModule|async_hooks|dispatcher|\baddon\b|\bcrate\b|\.node\b/i
  const [pure, native] = await Promise.all([bundled("index.ts"), bundled("native.ts")])
  expect(native.files).toEqual(expect.arrayContaining(files))
  expect(native.code).toMatch(words)
  expect(pure.files.filter((file) => files.includes(file))).toEqual([])
  expect(pure.code).not.toMatch(words)
}, 60_000)
