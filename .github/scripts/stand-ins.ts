import { existsSync } from "node:fs"
import { chmod } from "node:fs/promises"
import { join } from "node:path"

/** puts the programs a release script may find into a directory, which is to be its whole PATH */
export async function installStandIns(dir: string, standIns: Record<string, string>) {
  for (const [name, text] of Object.entries(standIns)) {
    await Bun.write(join(dir, name), text)
    await chmod(join(dir, name), 0o755)
  }
}

/** throws unless every program, looked up as the script looks it up, is its stand-in, and the environment has nothing but PATH, HOME, the known names and no login */
export async function onlyStandIns(standIns: Record<string, string>, env: Record<string, string>, known: string[]) {
  for (const [name, text] of Object.entries(standIns)) {
    const found = Bun.which(name, { PATH: env.PATH })
    if (!found || (await Bun.file(found).text()) !== text) throw new Error(`refusing to start: ${name} is ${found ?? "not there"}, not the stand-in`)
  }
  const login = [
    ...Object.keys(env).filter((name) => !["PATH", "HOME", ...known].includes(name)),
    ...[".npmrc", ".pypirc", ".config/gh", ".gitconfig", ".git-credentials", ".netrc"].filter((file) => existsSync(join(env.HOME!, file))),
  ]
  if (login.length) throw new Error(`refusing to start with ${login.join(", ")}`)
}
