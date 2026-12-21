import { join } from "node:path"

type Schema = {
  $ref?: string
  type?: string | string[]
  const?: unknown
  enum?: unknown[]
  properties?: Record<string, Schema>
  required?: string[]
  additionalProperties?: boolean | Schema
  items?: Schema
  prefixItems?: Schema[]
  allOf?: Schema[]
  oneOf?: Schema[]
  anyOf?: Schema[]
}

function exported(key: string) {
  return key.split("_").map(p => p[0]!.toUpperCase() + p.slice(1)).join("")
    .replace(/Id(s?)$/g, "ID$1").replace(/Url$/, "URL").replace(/^Ip$/, "IP")
    .replace(/^Cidr$/, "CIDR").replace(/Ttl/, "TTL").replace(/^Os$/, "OS").replace(/Etag$/, "ETag")
}

const model = (name: string) => name === "Error" ? "ErrorBody" : name
const quote = (s: string) => JSON.stringify(s)
const numbers = (ns: number[]) => "[]int{" + ns.join(", ") + "}"

function aligned(rows: string[][]) {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map(row => row[i]!.length)))
  return rows.map(row => "\t" + row.map((field, i) => field.padEnd(widths![i]!)).join(" ").trimEnd()).join("\n")
}

export function generate(source: string) {
  const spec = Bun.YAML.parse(source) as any
  const schemas: Record<string, Schema> = spec.components.schemas
  const models = new Map<string, string>()

  function resolve(s: Schema): Schema {
    if (!s.$ref) return s
    const name = s.$ref.split("/").pop()!
    if (!schemas[name]) throw Error("unresolved " + s.$ref)
    return schemas[name]!
  }

  function goType(s: Schema, name: string, optional = false): string {
    if (s.$ref) {
      const ref = model(s.$ref.split("/").pop()!)
      const target = resolve(s)
      return optional && target.type !== "array" && !(target.type === "object" && !target.properties) ? "*" + ref : ref
    }
    const union = s.properties ? undefined : s.oneOf ?? s.anyOf
    if (s.allOf || union?.every(branch => resolve(branch).properties)) {
      const variants = (s.allOf ?? union!).map(resolve)
      const required = variants.map(v => v.required ?? [])
      const properties: Record<string, Schema> = {}
      for (const variant of variants) {
        for (const [key, field] of Object.entries(variant.properties ?? {})) {
          const prev = properties[key]
          properties[key] = prev && prev.type !== field.type ? { anyOf: [prev, field] } : field
        }
      }
      s = {
        type: "object", properties,
        required: s.allOf ? required.flat() : required[0]!.filter(k => required.every(fields => fields.includes(k))),
      }
    } else if (union) {
      const actual = union.filter(v => v.type !== "null")
      if (actual.length === 1 && actual.length < union.length) return "*" + goType(actual[0]!, name)
      return "any"
    }
    const kinds = Array.isArray(s.type) ? s.type : [s.type]
    const nullable = kinds.includes("null")
    const actual = kinds.filter(t => t !== "null")
    if (actual.length > 1) return "any"
    const kind = actual[0] ?? (s.properties ? "object" : typeof (s.const ?? s.enum?.[0]))
    let type: string
    switch (kind) {
      case "integer": type = "int"; break
      case "number": type = "float64"; break
      case "string": type = "string"; break
      case "boolean": type = "bool"; break
      case "array":
        if (s.prefixItems) return "[" + s.prefixItems.length + "]any"
        return "[]" + goType(s.items ?? {}, name + "Item")
      case "object": {
        if (!s.properties) {
          const extra = s.additionalProperties
          type = "map[string]" + (typeof extra === "object" ? goType(extra, name + "Value") : "any")
          if (!nullable) return type
          break
        }
        const rows = Object.entries(s.properties).map(([key, child]) => {
          const opt = !s.required?.includes(key)
          const field = exported(key)
          const tag = '`json:"' + key + (opt ? ",omitzero" : "") + '"`'
          return [field, goType(child, name + field, opt), tag]
        })
        if (models.has(name)) throw Error("duplicate model " + name)
        models.set(name, "struct {\n" + aligned(rows) + "\n}")
        type = name
        break
      }
      case "undefined": return "any"
      default: throw Error(name + ": unsupported type " + kind)
    }
    if (optional && nullable) return "Nullable[" + type + "]"
    return (optional || nullable ? "*" : "") + type
  }

  for (const [key, schema] of Object.entries(schemas)) {
    const name = model(key)
    const type = goType(schema, name)
    if (!models.has(name)) models.set(name, type)
  }
  const ops: string[][] = []
  for (const [path, methods] of Object.entries<any>(spec.paths)) {
    for (const [verb, op] of Object.entries<any>(methods)) {
      if (!op.operationId) continue
      const params = [...methods.parameters ?? [], ...op.parameters ?? []].map(p =>
        p.$ref ? spec.components.parameters[p.$ref.split("/").pop()] : p)
      const keyed = params.some(p => p.in === "header" && p.name.toLowerCase() === "idempotency-key")
      const types = Object.keys(op.requestBody?.content ?? {})
      let response = "none"
      for (const [status, value] of Object.entries<any>(op.responses)) {
        if (!/^[123]\d\d$/.test(status)) continue
        if (status === "101" || op["x-kyora-websocket"]) response = "websocket"
        else if (value.content?.["application/x-ndjson"]) response = "ndjson"
        else if (value.content && response === "none") response = value.content["application/json"] ? "json" : "binary"
      }
      const fields = [verb.toUpperCase(), path, types.includes("application/json") ? "application/json" : types[0] ?? "", response]
      ops.push([quote(op.operationId) + ":", "{" + fields.map(quote).join(", ") + ", " + keyed + "},"])
    }
  }
  const codes = Object.entries<any>(spec["x-kyora-error-codes"]).map(([code, entry]) => {
    const retry = Array.isArray(entry.retryable) ? "false, " + numbers(entry.retryable) : entry.retryable + ", nil"
    return [quote(code) + ":", "{" + quote(entry.class) + ", " + numbers(entry.status) + ", " + retry + "},"]
  })
  return [
    "// Code generated by scripts/generate.ts from openapi.yaml. DO NOT EDIT.\n\npackage kyora",
    "const DefaultBaseURL = " + quote(spec.servers[0].url),
    "const SpecVersion = " + quote(spec.info.version),
    ...Array.from(models, ([name, type]) => "type " + name + " " + type),
    "var operations = map[string]operation{\n" + aligned(ops) + "\n}",
    "var catalog = map[string]classification{\n" + aligned(codes) + "\n}",
  ].join("\n\n") + "\n"
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..")
  const output = join(root, "generated.go")
  const code = generate(await Bun.file(join(root, "../typescript/openapi.yaml")).text())
  if (process.argv.includes("--check")) {
    if (!await Bun.file(output).exists() || await Bun.file(output).text() !== code) {
      console.error("generated.go is stale. Run bun scripts/generate.ts")
      process.exit(1)
    }
  } else await Bun.write(output, code)
}
