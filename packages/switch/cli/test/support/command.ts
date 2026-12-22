import { join, resolve } from "node:path"

const native = process.env.KYORA_TEST_BIN && resolve(process.env.KYORA_TEST_BIN)
/** what runs KYORA_TEST_BIN when that is a script: ["node"] for npm's dist/kyora.js */
const [bin, ...flags]: string[] = process.env.KYORA_TEST_RUNTIME ? JSON.parse(process.env.KYORA_TEST_RUNTIME) : []
const runtime = bin ? [Bun.which(bin) ?? bin, ...flags] : []

/** an empty bunfig, so a script the tests start never reads one of this repo */
export const NO_BUNFIG = process.platform === "win32" ? join(import.meta.dir, "empty.toml").replaceAll("\\", "/") : "/dev/null"

/** what the CLI calls itself in help and hints */
export const PROGRAM = "kyora switch"

/** starts the kyora under test */
export function command(): string[] {
  if (!native) throw new Error("set KYORA_TEST_BIN to the kyora to test: cargo build -p kyora-cli, then KYORA_TEST_BIN=../../../target/debug/kyora bun test")
  return [...runtime, native, "switch"]
}
