/**
 * macOS `security` over the JSON file FAKE_KEYCHAIN ({"<service>/<account>": value}). FAKE_KEYCHAIN_LOG gets every argv,
 * and stdin for `-i`. FAKE_SECURITY_READ_EXIT, _WRITE_EXIT and _DELETE_EXIT fail that kind of call with an exit code;
 * FAKE_SECURITY_DROP_WRITES takes a write, exits 0 and stores nothing.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"

const args = process.argv.slice(2)
const file = process.env.FAKE_KEYCHAIN!
const items: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
const log = (entry: unknown) => process.env.FAKE_KEYCHAIN_LOG && appendFileSync(process.env.FAKE_KEYCHAIN_LOG, `${JSON.stringify(entry)}\n`)
const fail = (name: string) => {
  const code = Number(process.env[name] ?? "0")
  if (code) process.exit(code)
}
const words = (line: string): string[] => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!)
const option = (from: string[], name: string) => (from.includes(name) ? from[from.indexOf(name) + 1] : undefined)
const key = (from: string[]) => `${option(from, "-s")}/${option(from, "-a")}`

function add(from: string[]): void {
  fail("FAKE_SECURITY_WRITE_EXIT")
  if (process.env.FAKE_SECURITY_DROP_WRITES) return
  const hex = option(from, "-X")
  items[key(from)] = hex === undefined ? (option(from, "-w") ?? "") : Buffer.from(hex, "hex").toString("utf8")
  writeFileSync(file, JSON.stringify(items))
}

if (args[0] === "find-generic-password") {
  log({ args })
  fail("FAKE_SECURITY_READ_EXIT")
  const value = items[key(args)]
  if (value === undefined) process.exit(44)
  process.stdout.write(`${/^[\x20-\x7e]*$/.test(value) ? value : Buffer.from(value, "utf8").toString("hex")}\n`)
} else if (args[0] === "delete-generic-password") {
  log({ args })
  fail("FAKE_SECURITY_DELETE_EXIT")
  if (items[key(args)] === undefined) {
    console.error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.")
    process.exit(44)
  }
  delete items[key(args)]
  writeFileSync(file, JSON.stringify(items))
} else if (args[0] === "add-generic-password") {
  log({ args })
  add(args)
} else if (args[0] === "-i") {
  const stdin = readFileSync(0, "utf8")
  log({ args, stdin })
  add(words(stdin.trim()))
} else process.exit(1)
