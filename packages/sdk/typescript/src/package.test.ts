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
