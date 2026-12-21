import { join } from "node:path"

type Schema = {
  $ref?: string
  type?: string | string[]
  const?: unknown
  properties?: Record<string, Schema>
  required?: string[]
  additionalProperties?: Schema | boolean
  items?: Schema
  prefixItems?: Schema[]
  allOf?: Schema[]
  oneOf?: Schema[]
  deprecated?: boolean
}
type Param = { name: string; in: string; $ref?: string }
type Operation = {
  operationId: string
  parameters?: Param[]
  requestBody?: { content: Record<string, unknown> }
  responses: Record<string, { content?: Record<string, unknown> }>
}
type Spec = {
  info: { version: string }
  servers: { url: string }[]
  components: { schemas: Record<string, Schema>; parameters: Record<string, Param> }
  paths: Record<string, Record<string, Operation> & { parameters?: Param[] }>
  "x-kyora-error-codes": Record<string, { status: number[]; class: string; retryable: boolean | number[] }>
}

const quote = JSON.stringify
const pascal = (s: string) => s.replace(/(^|_)(\w)/g, (_, _prefix, letter) => letter.toUpperCase())
const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase()
const nameOf = (s: string) => s === "Error" ? "ErrorBody" : s
const ref = (s: string) => nameOf(s.split("/").at(-1)!)

export function generate(source: string) {
  const spec = Bun.YAML.parse(source) as Spec
  const schemas = spec.components.schemas
  const requestSchemas = new Set<string>()
  function visitInput(node: unknown) {
    if (!node || typeof node !== "object") return
    if ("$ref" in node && typeof node.$ref === "string" && node.$ref.startsWith("#/components/schemas/")) {
      const key = node.$ref.split("/").at(-1)!
      if (requestSchemas.has(key)) return
      requestSchemas.add(key)
      visitInput(schemas[key])
    }
    for (const child of Object.values(node)) visitInput(child)
  }
  for (const path of Object.values(spec.paths)) {
    for (const op of Object.values(path)) {
      if ("requestBody" in op) visitInput(op.requestBody)
    }
  }
  const sensitive = new Set([
    "CreateTokenResponse", "CreateStorageKeyResponse", "CreateSecretRequest", "RotateSecretRequest",
    "ExecRequest", "ExecFrame", "ExecStartedFrame", "ExecOutputFrame", "CreateTerminalSessionRequest",
    "Share", "LoginResponse", "PresignResponse", "CreateSandboxRequestSecretsItem",
  ])
  const definitions = new Map<string, string>()
  const kindOf = (s: Schema) => s.type ?? (s.properties ? "object" : typeof s.const)
  function rust(schema: Schema, name: string, request: boolean): string {
    if (schema.$ref) return ref(schema.$ref)
    if (schema.allOf || (schema.oneOf && !schema.properties)) {
      const union = schema.oneOf
      const parts = (schema.allOf ?? union!).map(s => s.$ref ? schemas[ref(s.$ref)]! : s)
      if (union?.length === 2 && union[1]?.type === "null") return `Option<${rust(union[0]!, name, request)}>`
      if (parts.some(s => !s.properties)) throw new Error(`unsupported union ${name}`)
      const required = parts.flatMap(s => s.required ?? [])
      const properties: Record<string, Schema> = {}
      for (const part of parts) {
        for (const [key, field] of Object.entries(part.properties!)) {
          const prior = properties[key]
          const shape = (s: Schema) => quote(s.$ref ?? kindOf(s))
          properties[key] = prior && shape(prior) !== shape(field) ? {} : field
        }
      }
      return rust({
        type: "object",
        properties,
        required: union ? required.filter(key => parts.every(s => s.required?.includes(key))) : required,
      }, name, request)
    }
    const kind = kindOf(schema)
    if (Array.isArray(kind)) {
      const types = kind.filter(t => t !== "null")
      const inner = types.length === 1 ? rust({ ...schema, type: types[0] }, name, request) : "Value"
      return kind.includes("null") ? `Option<${inner}>` : inner
    }
    switch (kind) {
      case "integer": return "i64"
      case "string": return "String"
      case "number": return "f64"
      case "boolean": return "bool"
      case "undefined": return "Value"
      case "array":
        if (schema.prefixItems) return `(${schema.prefixItems.map((s, i) => rust(s, name + i, request)).join(", ")})`
        return `Vec<${rust(schema.items ?? {}, name + "Item", request)}>`
      case "object": {
        const extra = schema.additionalProperties
        if (!schema.properties) return `BTreeMap<String, ${typeof extra === "object" ? rust(extra, name + "Value", request) : "Value"}>`
        const fields: string[] = []
        for (const [key, field] of Object.entries(schema.properties)) {
          if (field.deprecated) continue
          let ty = rust(field, name + pascal(key), request)
          const attrs: string[] = []
          const id = snake(key)
          if (id !== key) attrs.push(`rename = ${quote(key)}`)
          if (!schema.required?.includes(key)) {
            attrs.push('skip_serializing_if = "Option::is_none"')
            if (ty.startsWith("Option<") || name === "ExecCancelResponse") attrs.push("default", 'deserialize_with = "present"')
            ty = `Option<${ty}>`
          }
          if (attrs.length) fields.push(`    #[serde(${attrs.join(", ")})]`)
          fields.push(`    pub ${["type","ref","match","priv","use","async","in","move","box"].includes(id) ? "r#" : ""}${id}: ${ty},`)
        }
        if (definitions.has(name)) throw new Error(`duplicate ${name}`)
        const open = request ? "" : "#[non_exhaustive]\n"
        const debug = sensitive.has(name) ? "" : "Debug, "
        const custom = sensitive.has(name) ? `\nredacted_debug!(${name});` : ""
        definitions.set(name, `${open}#[derive(Clone, ${debug}Default, Deserialize, Serialize)]\npub struct ${name} {\n${fields.join("\n")}\n}${custom}`)
        return name
      }
      default: throw new Error(`unsupported type ${kind} in ${name}`)
    }
  }
  for (const [key, schema] of Object.entries(schemas)) {
    const name = nameOf(key)
    const ty = rust(schema, name, requestSchemas.has(key))
    if (name !== ty) definitions.set(name, `pub type ${name} = ${ty};`)
  }
  const operations: string[] = []
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of ["get", "post", "put", "patch", "delete", "head"]) {
      const op = item[method]
      if (!op) continue
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])]
        .map(p => p.$ref ? spec.components.parameters[ref(p.$ref)]! : p)
      const keyed = params.some(p => p.in === "header" && p.name.toLowerCase() === "idempotency-key")
      const inputs = Object.keys(op.requestBody?.content ?? {})
      const outputs = Object.entries(op.responses).filter(([status]) => /^[12]\d\d$/.test(status))
        .flatMap(([, response]) => Object.keys(response.content ?? {}))
      const kind = (types: string[]) => types.includes("application/json") ? "Json"
        : types.includes("application/x-ndjson") ? "Ndjson" : types.length ? "Binary" : "None"
      operations.push(`    Operation { id: ${quote(op.operationId)}, method: ${quote(method.toUpperCase())}, path: ${quote(path)}, keyed: ${keyed}, input: BodyKind::${kind(inputs)}, content_types: &${quote(inputs)}, output: BodyKind::${kind(outputs)} },`)
    }
  }
  const errors = Object.entries(spec["x-kyora-error-codes"]).map(([code, e]) => {
    const retry = Array.isArray(e.retryable) ? `Retryable::Statuses(&${quote(e.retryable)})` : `Retryable::Always(${e.retryable})`
    return `    ErrorCode { code: ${quote(code)}, statuses: &${quote(e.status)}, class: Class::${pascal(e.class)}, retryable: ${retry} },`
  })
  return `// generated by scripts/generate.ts from openapi.yaml
use std::collections::BTreeMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use crate::{Class, error::{ErrorCode, Retryable}, http::{BodyKind, Operation}, present};

pub const DEFAULT_BASE_URL: &str = ${quote(spec.servers[0]!.url)};
pub const SPEC_VERSION: &str = ${quote(spec.info.version)};

${[...definitions.values()].join("\n\n")}

pub(crate) const OPERATIONS: &[Operation] = &[
${operations.join("\n")}
];

pub(crate) const ERROR_CODES: &[ErrorCode] = &[
${errors.join("\n")}
];
`
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..")
  const output = join(root, "src/wire.rs")
  const generated = generate(await Bun.file(join(root, "../typescript/openapi.yaml")).text())
  if (process.argv.includes("--check")) {
    if (!await Bun.file(output).exists() || await Bun.file(output).text() !== generated) {
      throw new Error("stale src/wire.rs, run bun scripts/generate.ts")
    }
  } else {
    await Bun.write(output, generated)
  }
}
