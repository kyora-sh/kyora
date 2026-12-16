import { userInfo } from "node:os"
import { run } from "./runtime"

export const KEYCHAIN_SERVICE = "Claude Code-credentials"

const STDIN_LIMIT = 4096

/** a blob too long for `security -i` */
export class KeychainTooLarge extends Error {}

export function keychainAccount(): string {
  return userInfo().username
}

/**
 * Set KYORA_SWITCH_NO_KEYCHAIN=1 to keep credentials in files only. A test run is
 * refused outright, because reaching the real login keychain from one signs the
 * developer out of their own CLI.
 */
export function keychainSupported(): boolean {
  if (process.env.KYORA_SWITCH_NO_KEYCHAIN === "1") return false
  if (process.env.NODE_ENV === "test") return false
  return process.platform === "darwin"
}

/**
 * Reads the blob back, decoding the hex form `security` falls back to whenever the
 * value holds a non-ASCII or control byte. A JSON credential document is never all-hex.
 */
export async function keychainRead(service = KEYCHAIN_SERVICE, account = keychainAccount()): Promise<string | null> {
  const result = await run(["security", "find-generic-password", "-a", account, "-w", "-s", service])
  if (result.code === 44) return null
  if (result.code !== 0) throw new Error(`keychain read failed (exit ${result.code})`)

  const value = result.stdout.trim()
  if (value.length === 0) return null
  if (value.length % 2 === 0 && /^[0-9a-f]+$/.test(value)) return Buffer.from(value, "hex").toString("utf8")
  return value
}

export async function keychainDelete(service = KEYCHAIN_SERVICE, account = keychainAccount()): Promise<void> {
  const result = await run(["security", "delete-generic-password", "-a", account, "-s", service])
  if (result.code !== 0 && !/could not be found/i.test(result.stderr)) {
    throw new Error(`keychain delete failed: ${result.stderr.trim() || `exit ${result.code}`}`)
  }
}

const asciiCommand = (secret: string, service: string, account: string): string => `add-generic-password -U -a "${account}" -s "${service}" -w "${secret}"\n`

const ASCII_VALUE = /^[\x21\x23-\x5b\x5d-\x7e]+$/

/** whether an `ascii` keychainWrite of this value would be taken, so nothing is replaced that could not be put back */
export const keychainWritable = (secret: string, service: string, account: string): boolean =>
  ASCII_VALUE.test(secret) && Buffer.byteLength(asciiCommand(secret, service, account)) <= STDIN_LIMIT

/** Sends the value over stdin only. The keychain's interactive mode truncates lines past 4096 bytes. */
export async function keychainWrite(secret: string, service = KEYCHAIN_SERVICE, account = keychainAccount(), options: { ascii?: boolean } = {}): Promise<void> {
  if (/["\\\r\n]/.test(account) || /["\\\r\n]/.test(service)) {
    throw new Error(`cannot quote keychain account "${account}" or service "${service}"`)
  }
  if (options.ascii && !ASCII_VALUE.test(secret)) throw new Error("keychain value is not plain ASCII")

  const command = options.ascii ? asciiCommand(secret, service, account) : `add-generic-password -U -a "${account}" -s "${service}" -X ${Buffer.from(secret, "utf8").toString("hex")}\n`

  if (Buffer.byteLength(command) > STDIN_LIMIT) throw new KeychainTooLarge("too large for the keychain's stdin")
  const { code } = await run(["security", "-i"], { stdin: command })
  if (code !== 0) throw new Error(`keychain write failed (exit ${code})`)
  if ((await keychainRead(service, account))?.trim() !== secret.trim()) throw new Error("keychain write verification failed")
}
