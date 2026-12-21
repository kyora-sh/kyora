import { expect, setDefaultTimeout, test } from "bun:test"
import { COMMANDS, SUBCOMMANDS } from "./completion"
import { kyora, useKyora } from "../test/support/kyora-vms"

setDefaultTimeout(30_000)
useKyora()

test("run and tui are unknown at the top level and absent from help and completion", async () => {
  const help = await kyora(["--help"])
  expect(help.code).toBe(0)
  for (const command of ["run", "tui"]) {
    expect(await kyora([command])).toEqual({
      code: 125,
      stdout: "",
      stderr: `[kyora] unknown command "${command}"\n[kyora] run \`kyora --help\` for usage\n`,
    })
    expect(help.stdout).not.toContain(`kyora ${command}`)
    expect(COMMANDS.split(" ")).not.toContain(command)
  }
  expect(SUBCOMMANDS.split(" ")).toContain("run")
  expect((await kyora(["vms", "completion", "bash"])).stdout).toContain(`if [ "$COMP_CWORD" -eq 1 ]; then words="${COMMANDS}"`)
  expect((await kyora(["vms", "completion", "zsh"])).stdout).toContain(`if (( CURRENT == 2 )); then candidates=(${COMMANDS})`)
  expect((await kyora(["vms", "completion", "fish"])).stdout).toContain(`complete -c kyora -n '__fish_use_subcommand' -a '${COMMANDS}'`)
})
