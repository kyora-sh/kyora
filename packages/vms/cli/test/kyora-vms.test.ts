import { expect, setDefaultTimeout, test } from "bun:test"
import { makeRepo } from "./support/fixtures"
import { alias, kyora, root, useKyora } from "./support/kyora-vms"

const FAILED = 125
const notice = "[kyora] kyora vms is deprecated and will be removed in a later version; use kyora vm\n"

setDefaultTimeout(30_000)
useKyora()

test("kyora vm runs the command with its arguments and exits with its exit code", async () => {
  const repo = await makeRepo(root)
  const args = ["run", "--", "sh", "-c", "echo \"$1 $2\"; echo err >&2; exit 7", "sh", "two words", "--json"]
  const direct = await kyora(["vm", ...args], repo)
  expect(direct.code).toBe(7)
  expect(direct.stdout).toBe("two words --json\n")
  expect(direct.stderr).toContain("err\n")
  expect(direct.stderr).toMatch(/^\[kyora\] sb_\w+: create /m)
  expect(direct.stderr).not.toContain("deprecated")
  const deprecated = await kyora(["vms", ...args], repo)
  expect(deprecated.code).toBe(direct.code)
  expect(deprecated.stdout).toBe(direct.stdout)
  expect(deprecated.stderr).toStartWith(notice)
  expect(deprecated.stderr.slice(notice.length)).not.toContain("deprecated")
  expect(deprecated.stderr).toMatch(/^\[kyora\] sb_\w+: create /m)
  expect(deprecated.stderr).toContain("err\n")
  const viaAlias = await alias(args, repo)
  expect(viaAlias.code).toBe(7)
  expect(viaAlias.stdout).toBe(direct.stdout)
  expect(viaAlias.stderr).toMatch(/^\[kyora-vms\] sb_\w+: create /m)
  expect(viaAlias.stderr).not.toContain("deprecated")
})

test("kyora --help lists kyora vm, its old spellings and the account commands", async () => {
  const { stdout, code } = await kyora(["--help"])
  expect(code).toBe(0)
  for (const line of ["kyora vm …", "kyora login [--url URL]"]) expect(stdout).toContain(line)
  expect(stdout).toContain("kyora vms is the deprecated spelling of kyora vm.")
  expect(stdout).toContain("kyora-vms is deprecated: kyora-vms <args> is kyora vm <args>.")
  expect(stdout).not.toMatch(/[\u2013\u2014]/)
})

test("kyora vm help is kyora-vms help, and names kyora vm", async () => {
  const help = await kyora(["vm", "--help"])
  expect(help.code).toBe(0)
  expect(help.stderr).toBe("")
  expect(help.stdout).toStartWith("kyora vm: run commands in disposable VMs")
  expect(help.stdout).toContain("kyora vm create [name] [options]")
  expect(help.stdout).not.toContain("kyora-vms ")
  expect(help.stdout).not.toContain("kyora vms")
  expect(await alias(["--help"])).toEqual(help)
  expect(await kyora(["vm", "help"])).toEqual(help)
  expect(await kyora(["vms", "--help"])).toEqual({ ...help, stderr: notice })
})

test("kyora-vms run and kyora vm run both require a command after --", async () => {
  const run = await alias(["run"])
  const direct = await kyora(["vm", "run"])
  expect(run).toEqual({ ...direct, stderr: direct.stderr.replaceAll("[kyora] ", "[kyora-vms] ") })
  expect(run.stdout).toBe("")
  expect(run.stderr).toContain("[kyora-vms] no command: put it after --")
  expect(direct.stderr).toContain("[kyora] no command: put it after --")
  expect(run.code).toBe(FAILED)
})

test("kyora login is kyora vm login", async () => {
  const { stdout, code } = await kyora(["vm", "--help"])
  expect(code).toBe(0)
  const top = await kyora(["login", "extra"])
  expect(top).toEqual(await kyora(["vm", "login", "extra"]))
  expect(top.stderr).toContain("login takes no arguments")
  expect(stdout).toContain("kyora vm login [--url URL]")
})

test("unknown commands exit 125 and point at the right help", async () => {
  const vm = await kyora(["vm", "frobnicate"])
  expect(vm.code).toBe(FAILED)
  expect(vm.stderr).toContain("unknown command \"frobnicate\"; run `kyora vm --help`")
  expect(vm.stderr).not.toContain("deprecated")
  expect(await kyora(["vms", "frobnicate"])).toEqual({ ...vm, stderr: notice + vm.stderr })
  const top = await kyora(["frobnicate"])
  expect(top.code).toBe(FAILED)
  expect(top.stderr).toBe("[kyora] unknown command \"frobnicate\"\n[kyora] run `kyora --help` for usage\n")
})

test("kyora vms keeps JSON intact and installed completion scripts quiet", async () => {
  expect((await kyora(["vm", "create", "brisk-otter"])).code).toBe(0)
  const list = await kyora(["vm", "ls", "--json"])
  expect(list.code).toBe(0)
  expect(list.stderr).toBe("")
  expect(JSON.parse(list.stdout)).toMatchObject({ sandboxes: [{ name: "brisk-otter" }] })
  expect(await kyora(["vms", "ls", "--json"])).toEqual({ ...list, stderr: notice })
  const names = await kyora(["vms", "__complete"])
  expect(names).toEqual({ code: 0, stdout: "brisk-otter\n", stderr: "" })
  expect(await kyora(["vm", "__complete"])).toEqual(names)
})

test("kyora vm completion registers both bins and calls kyora vm for names", async () => {
  for (const [shell, registration] of [
    ["bash", "complete -F _kyora kyora kyora-vms"],
    ["zsh", "compdef _kyora kyora kyora-vms"],
    ["fish", "complete -c kyora-vms -f"],
  ] as const) {
    const script = await kyora(["vm", "completion", shell])
    expect(script.code).toBe(0)
    expect(script.stderr).toBe("")
    expect(script.stdout.split("\n")[0]).toContain(`kyora vm completion ${shell}`)
    expect(script.stdout).toContain(registration)
    expect(script.stdout).toContain("kyora vm __complete")
    expect(script.stdout).not.toContain("kyora vms")
    expect(await alias(["completion", shell])).toEqual(script)
    expect(await kyora(["vms", "completion", shell])).toEqual({ ...script, stderr: notice })
  }
})
