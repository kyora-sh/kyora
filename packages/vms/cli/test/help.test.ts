import { expect, test } from "bun:test"
import { join } from "node:path"
import { cli, ENTRY, KYORA_ENTRY, sh, TEST_HOME, UNDER_NATIVE } from "./support/fixtures"

const env = { HOME: TEST_HOME, PATH: process.env.PATH }
const { version } = await Bun.file(join(import.meta.dir, "..", "package.json")).json()

test("--version and -v print the package's version", async () => {
  for (const args of [["--version"], ["-v"], ["vms", "--version"], ["vms", "ls", "-v"]]) {
    expect(await cli(args, { env, entry: KYORA_ENTRY })).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" })
  }
})

test("help is the text of the TypeScript CLI, whichever way it is asked for", async () => {
  const source = (...args: string[]) => `${sh([process.execPath, "--no-env-file", KYORA_ENTRY, ...args])}\n`
  const [typescript, vms] = [source("--help"), source("vms", "--help")]
  const root = UNDER_NATIVE ? await Bun.file(join(import.meta.dir, "../../native/src/commands/help/kyora.txt")).text() : typescript
  // the one line the TypeScript CLI does not have
  expect(root.replace(/^  kyora update .*\n/m, "")).toBe(typescript)
  for (const args of [[], ["help"], ["--help"], ["-h"]]) expect(await cli(args, { env, entry: KYORA_ENTRY })).toEqual({ code: 0, stdout: root, stderr: "" })
  for (const args of [["vms"], ["vms", "help"], ["vms", "-h"], ["vms", "ls", "--help"]]) expect(await cli(args, { env, entry: KYORA_ENTRY })).toEqual({ code: 0, stdout: vms, stderr: "" })
  expect(await cli([], { env, entry: ENTRY })).toEqual({ code: 0, stdout: vms, stderr: "" })
})

test("options a command does not take are refused before anything runs", async () => {
  const refused = async (...args: string[]) => (await cli(["vms", ...args], { env, entry: KYORA_ENTRY })).stderr.split("\n")[0]
  expect(await refused("ls", "--ttl", "1h")).toBe("[kyora] ls does not take --ttl")
  expect(await refused("ls", "--json", "--all", "--ttl", "1h")).toBe("[kyora] ls does not take --all")
  expect(await refused("health", "--", "b")).toBe("[kyora] health takes no command after --")
  expect(await refused("ls", "--json=1")).toBe("[kyora] Option '--json' does not take an argument (options for the remote command go after --)")
  expect(await refused("run", "--timeout", "--", "make")).toBe("[kyora] Option '--timeout <value>' argument missing")
})
