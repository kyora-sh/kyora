import { readFileSync } from "node:fs"

/**
 * Runs the CLI suite in this folder against KYORA_TEST_BIN on Windows, without what test/native-not-yet.txt and
 * test/native-not-on-windows.txt leave out. A line there is a file, or `file > describe > test` for one test of it.
 * SHARD=1/2 runs every second file.
 */
const [shard, shards] = (process.env.SHARD ?? "1/1").split("/").map(Number) as [number, number]

const left = ["test/native-not-yet.txt", "test/native-not-on-windows.txt"]
  .flatMap((list) => readFileSync(list, "utf8").split("\n"))
  .map((line) => line.replace(/(^| +)# .*/, "").trim())
  .filter(Boolean)

const cases = Map.groupBy(left.filter((line) => line.includes(" > ")), (line) => line.slice(0, line.indexOf(" > ")))
const files = [...new Bun.Glob("test/*.test.ts").scanSync()].map((file) => file.replaceAll("\\", "/")).sort().filter((file, index) => index % shards === shard - 1 && !left.includes(file))

/** matches every test but those of `lines`, as bun names them: their describes and their own name, with a space between */
const allBut = (lines: string[]) => {
  const names = lines.map((line) => line.split(" > ").slice(1).join(" ").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
  return `^(?!(?:${names.join("|")})$)`
}

const runs = [files.filter((file) => !cases.has(file)), ...files.filter((file) => cases.has(file)).map((file) => [file, "-t", allBut(cases.get(file)!)])]
let failed = 0
for (const args of runs) {
  const { exitCode } = Bun.spawnSync([process.execPath, "test", ...args, ...process.argv.slice(2)], { stdio: ["ignore", "inherit", "inherit"] })
  if (exitCode !== 0) failed = 1
}
process.exit(failed)
