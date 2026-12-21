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
    .replace(/Dcv$/, "DCV").replace(/Cpu/, "CPU").replace(/^Asn$/, "ASN")
    .replace(/^Cidr$/, "CIDR").replace(/Ttl/, "TTL").replace(/^Os$/, "OS").replace(/Etag$/, "ETag")
}

const names: Record<string, string> = {
  Error: "ErrorBody", DnsRecord: "DNSRecord", BucketCors: "BucketCORS", SetBucketCorsRequest: "SetBucketCORSRequest",
  ObjectListObjectsItem: "StoredObject", StorageAuditEventsItem: "StorageEvent",
  CompleteUploadRequestPartsItem: "UploadPart", CompleteMultipartObjectRequestPartsItem: "ObjectPart",
  CreateDomainRequestDCV: "DCVMethod", CreateSandboxRequestNetwork: "NetworkMode",
  SandboxRestoredFromKind: "SnapshotKind", CreateSnapshotRequestKind: "SnapshotKind",
  ExecFrameStream: "OutputStream", SecretBindingMethodsItem: "HTTPMethod", PresignRequestMethod: "PresignMethod",
  CreateSandboxRequestSecretsItem: "SandboxSecret", SandboxStatsSandboxesItem: "SandboxSample",
  MeMembershipsItem: "Membership", FleetImageRegionsItem: "FleetImageRegion", DomainMissingItem: "MissingRecord",
}
const model = (name: string) => names[name] ?? name
const symbol = (s: string) => exported(s.replace(/[^a-zA-Z0-9]+/g, "_")).replace(/Http$/, "HTTP").replace(/Api$/, "API").replace(/Cors$/, "CORS")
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
  const enums = new Map<string, string>()
  const constants: string[] = []
  function addConstants(prefix: string, values: string[], typed = true) {
    const rows = values.map(v => [prefix + symbol(v), (typed ? prefix + " " : "") + "= " + quote(v)])
    constants.push("const (\n" + aligned(rows) + "\n)")
  }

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
          properties[key] = prev && JSON.stringify(prev.type) !== JSON.stringify(field.type) ? { anyOf: [prev, field] } : field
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
    if (kind === "string" && s.enum?.length) {
      const signature = JSON.stringify(s.enum)
      let type = enums.get(signature)
      if (!type) {
        type = model(name)
        enums.set(signature, type)
        models.set(type, "string")
        addConstants(type, s.enum as string[])
      }
      return (optional ? "*" : "") + type
    }
    let type: string
    switch (kind) {
      case "integer": type = /(At|Bytes|Size|Length|Stdout|Stderr|Seq|From|To|Ms|ObjectsDeleted|ASN)$/.test(name) ? "int64" : "int"; break
      case "number": type = "float64"; break
      case "string": type = "string"; break
      case "boolean": type = "bool"; break
      case "array":
        if (s.prefixItems) return "[" + s.prefixItems.length + "]any"
        return "[]" + goType(s.items ?? {}, model(name + "Item"))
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
          let fieldType = goType(child, model(name + field), opt)
          if (!opt && fieldType.startsWith("[]") && name.endsWith("Request")) {
            fieldType = "Array[" + fieldType.slice(2) + "]"
          }
          return [field, fieldType, tag]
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
  const binary: string[][] = []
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
      if (fields[2] && fields[2] !== "application/json") binary.push([quote(op.operationId) + ":", "true,"])
      ops.push([quote(op.operationId) + ":", "{" + fields.map(quote).join(", ") + ", " + keyed + "},"])
    }
  }
  const codes = Object.entries<any>(spec["x-kyora-error-codes"]).map(([code, entry]) => {
    const retry = Array.isArray(entry.retryable) ? "false, " + numbers(entry.retryable) : entry.retryable + ", nil"
    return [quote(code) + ":", "{" + quote(entry.class) + ", " + numbers(entry.status) + ", " + retry + "},"]
  })
  addConstants("Code", Object.keys(spec["x-kyora-error-codes"]), false)
  addConstants("Class", [...new Set<string>(Object.values<any>(spec["x-kyora-error-codes"]).map(v => v.class))], false)
  const header = "// Code generated by scripts/generate.ts from openapi.yaml. DO NOT EDIT.\n\npackage "
  const sdk = [
    header + "kyora",
    "const DefaultBaseURL = " + quote(spec.servers[0].url),
    "const SpecVersion = " + quote(spec.info.version),
    ...Array.from(models, ([name, type]) => "type " + name + " " + type),
    ...constants,
    "var operations = map[string]operation{\n" + aligned(ops) + "\n}",
    "var catalog = map[string]classification{\n" + aligned(codes) + "\n}",
  ].join("\n\n") + "\n"
  const adapter = header + "main\n\nvar binaryRequest = map[string]bool{\n" + aligned(binary) + "\n}\n"
  return { "generated.go": sdk, "conformance/generated.go": adapter }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..")
  const files = generate(await Bun.file(join(root, "../typescript/openapi.yaml")).text())
  for (const [file, code] of Object.entries(files)) {
    const output = join(root, file)
    if (process.argv.includes("--check")) {
      if (!await Bun.file(output).exists() || await Bun.file(output).text() !== code) {
        console.error(file + " is stale. Run bun scripts/generate.ts")
        process.exit(1)
      }
    } else await Bun.write(output, code)
  }
}
