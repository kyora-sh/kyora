import { expect, test } from "bun:test"
import { PROGRAM } from "./support/command"
import { useMachine } from "./support/machine"

const m = useMachine()

// a repository could otherwise plant env that redirects credentials, or run code before the CLI does
test("a directory's .env and bunfig.toml stay out of the CLI", async () => {
  m.write("repo/.env", `KYORA_SWITCH_DIR=${m.at("planted")}\n`)
  m.write("repo/bunfig.toml", 'preload = ["./planted.ts"]\n')
  m.write("repo/planted.ts", 'console.log("PLANTED CODE RAN")\n')
  const { done } = m.spawn(["doctor"], { cwd: m.at("repo"), env: { KYORA_SWITCH_DIR: undefined } })
  const result = await done
  expect(result.code).toBe(0)
  expect(result.all).not.toContain("PLANTED CODE RAN")
  expect(result.out).toStartWith(`slots: ${m.at("home", ".kyora", "switch")}\n`)
})

test("help is one text under every spelling, named after the command that ran", async () => {
  const help = await m.run("--help")
  expect(help).toMatchObject({ code: 0, err: "" })
  expect(help.out).toStartWith(`${PROGRAM}: hot-swap Claude Code, Codex, OpenCode, Muse, Grok Build and Antigravity logins\n\nusage:\n  ${PROGRAM} claude save <slot>       store the Claude account you are logged into\n`)
  expect(help.out).toEndWith("load backs the outgoing login up first, so a switch made before saving is still\nrecoverable.\n")
  for (const args of [["-h"], ["help"], ["claude", "--help"]]) expect((await m.run(...args)).out).toBe(help.out)
})

test("arguments it does not know are refused with exit 2 and nothing on stdout", async () => {
  const cases: [string[], string][] = [
    [["bogus"], `unknown command "bogus"; run \`${PROGRAM} --help\``],
    [["claude", "frobnicate"], `unknown claude command "frobnicate"; run \`${PROGRAM} --help\``],
    [["refresh", "--no-renew"], "--no-renew and refresh contradict each other"],
    [["codex", "refresh", "--no-renew"], "--no-renew and refresh contradict each other"],
    [["usage", "--refresh", "--no-renew"], "--no-renew and refresh contradict each other"],
    [["claude", "save"], "save needs a slot name"],
    [["claude", "load"], "load needs a slot name"],
    [["claude", "use"], "load needs a slot name"],
    [["claude", "rm"], "rm needs a slot name"],
    [["claude", "rename"], "rename needs the current name"],
    [["claude", "rename", "a"], "rename needs the new name"],
    [["claude", "team", "a"], "team is a muse command"],
    [["claude", "web-login", "a"], "web-login is not available for claude"],
    [["claude", "web-logout", "a"], "web-logout is not available for claude"],
  ]
  for (const [args, message] of cases) expect([args, await m.run(...args)]).toEqual([args, { code: 2, out: "", err: `[kyora-switch] ${message}\n`, all: expect.any(String) }])
}, 15_000)

test("options are parsed as node's parseArgs does, with its words for a wrong one", async () => {
  const unknown = (option: string) => `Unknown option '${option}'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "${option}"`
  const cases: [string[], string][] = [
    [["--nope"], unknown("--nope")],
    [["-x"], unknown("-x")],
    [["status", "--local"], unknown("--local")],
    [["status", "--since", "now"], unknown("--since")],
    [["status", "--json=yes"], "Option '--json' does not take an argument"],
    [["tokens", "--since"], "Option '--since <value>' argument missing"],
  ]
  for (const [args, message] of cases) {
    const run = await m.run(...args)
    expect([args, run.code, run.out, run.err]).toEqual([args, 2, "", `[kyora-switch] ${message}\n`])
  }
  expect((await m.run("claude", "list", "--no-renew")).code).toBe(0)
})
