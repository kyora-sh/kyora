import { Ajv } from "ajv"
import schema from "./case.schema.json" with { type: "json" }

export function* stdoutFrames(bytes: number) {
  while (bytes > 0) {
    const length = Math.min(32768, bytes)
    yield "x".repeat(length)
    bytes -= length
  }
}

export interface Reply {
  status: number
  headers?: Record<string, string>
  json?: unknown
  base64?: string
  chunks?: (string | { stdoutBytes: number })[]
  delayMs?: number
  chunkDelayMs?: number
  break?: boolean
  stall?: boolean
}

export interface Step {
  method: string
  path: string
  headers?: Record<string, string | null>
  query?: Record<string, string | string[]>
  json?: unknown
  base64?: string
  size?: number
  sha256?: string
  tar?: Record<string, string | { text: string; mode: number }>
  minDelayMs?: number
  reply: Reply
}

export interface Case {
  rules?: string[]
  envToken?: string
  client?: { token?: string }
  calls: {
    method: string
    args?: Record<string, unknown>
    options?: Record<string, unknown>
    ignoreResponseFields?: string[]
    inspect?: boolean
    failOutput?: boolean
    outputDelayMs?: number
    requests: Step[]
    expect: { result?: unknown; error?: Record<string, unknown> | Record<string, unknown>[]; events?: unknown[] }
  }[]
}

type Method = { operations: string[]; args: Record<string, string>; result: string; options?: string | Record<string, string> }
export const surface = Bun.YAML.parse(await Bun.file(import.meta.dir + "/interface.yaml").text()) as {
  spec: string
  defaults: { baseUrl: string }
  types: Record<string, Record<string, string>>
  methods: Record<string, Method>
  rules: Record<string, string>
  notYet: { operations: string[]; reason: string }[]
}
export const spec = Bun.YAML.parse(await Bun.file(import.meta.dir + "/" + surface.spec).text()) as {
  servers: { url: string }[]
  paths: Record<string, Record<string, { operationId?: string }>>
  components: { schemas: Record<string, unknown> }
}

const ajv = new Ajv({ allErrors: true, allowUnionTypes: true })
const validate = ajv.compile<Case>(schema)
export const files = Array.from(new Bun.Glob("*.json").scanSync(import.meta.dir + "/cases")).sort()

export async function readCase(name: string) {
  const data: unknown = await Bun.file(import.meta.dir + "/cases/" + name).json()
  if (!validate(data)) throw new Error(`${name}: ${ajv.errorsText(validate.errors)}`)
  return data
}

export function hasKeyBinding(value: unknown): value is { key: string } {
  return !!value && typeof value === "object" && "key" in value && typeof value.key === "string" && value.key.startsWith("$key:")
}

export function compare(step: string, expected: unknown, got: unknown) {
  if (!Bun.deepEquals(expected, got, true)) {
    const display = (value: unknown) => JSON.stringify(value, (_, field) =>
      typeof field === "string" && field.length > 1024 ? field.slice(0, 1024) + "..." : field)
    throw new Error(`${step}: expected ${display(expected)}, got ${display(got)}`)
  }
}
