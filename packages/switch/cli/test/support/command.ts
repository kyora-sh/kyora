import { join, resolve } from "node:path"

const native = process.env.KYORA_TEST_BIN && resolve(process.env.KYORA_TEST_BIN)
const throughKyora = Boolean(native) || process.env.KYORA_TEST_SWITCH === "kyora"
const src = join(import.meta.dir, "..", "..", "src", "index.ts")
const kyora = join(import.meta.dir, "..", "..", "..", "..", "vms", "cli", "src", "kyora.ts")

export const UNDER_NATIVE = Boolean(native)

/** what the CLI calls itself in help and hints */
export const PROGRAM = throughKyora ? "kyora switch" : "kyora-switch"

/** KYORA_TEST_BIN as `kyora switch`, else the TypeScript `kyora switch` under KYORA_TEST_SWITCH=kyora, else kyora-switch */
export function command(preload?: string): string[] {
  if (native) return [native, "switch"]
  const bun = [process.execPath, "--no-env-file", "--config=/dev/null", ...(preload ? ["--preload", preload] : [])]
  return throughKyora ? [...bun, kyora, "switch"] : [...bun, src]
}
