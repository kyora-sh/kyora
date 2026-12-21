import { expect, test } from "bun:test"
import { files, readCase, spec, surface } from "./contract.js"

test("each OpenAPI operation has a helper or one reason for deferral", () => {
  const operations = Object.values(spec.paths).flatMap((path) => Object.values(path).flatMap((op) => op.operationId ?? []))
  const covered = new Set(Object.values(surface.methods).flatMap((method) => method.operations).filter((id) => id !== "*"))
  for (const { operations, reason } of surface.notYet) {
    expect(reason.trim()).not.toBe("")
    for (const id of operations) {
      expect(covered.has(id)).toBeFalse()
      covered.add(id)
    }
  }
  expect([...covered].sort()).toEqual(operations.sort())
})

test("wire references select schemas in the spec", () => {
  for (const [, name] of JSON.stringify(surface).matchAll(/wire\.(\w+)/g)) {
    expect(spec.components.schemas).toHaveProperty(name!)
  }
})

function fields(type: string | Record<string, string>): string[] {
  const model = typeof type === "string" ? surface.types[type]! : type
  const { extends: base, ...own } = model
  return [...Object.keys(own), ...(base ? fields(base) : [])]
}

test("every method and rule has a case", async () => {
  const methods = new Set<string>()
  const rules = new Set<string>()
  for (const name of files) {
    const data = await readCase(name)
    for (const rule of data.rules ?? []) rules.add(rule)
    for (const call of data.calls) methods.add(call.method)
  }
  expect([...methods].sort()).toEqual(Object.keys(surface.methods).sort())
  expect([...rules].sort()).toEqual(Object.keys(surface.rules).sort())
})

for (const name of files) {
  test(`${name} matches the schema and interface`, async () => {
    const data = await readCase(name)
    for (const call of data.calls) {
      const method = surface.methods[call.method]!
      expect(method).toBeDefined()
      for (const arg of Object.keys(call.args ?? {})) expect(method.args).toHaveProperty(arg)
      for (const [arg, type] of Object.entries(method.args)) {
        if (!type.endsWith("?")) expect(call.args).toHaveProperty(arg)
      }
      for (const option of Object.keys(call.options ?? {})) expect(fields(method.options ?? "Call")).toContain(option)
      for (const step of call.requests) {
        const path = Object.keys(spec.paths).find((template) => {
          const segments = template.split("/")
          const actual = step.path.split("/")
          if (!template.endsWith("{objectKey}") && actual.length !== segments.length) return false
          return segments.every((part, i) => part.startsWith("{") ? !!actual[i] : part === actual[i])
        })
        expect(path).toBeDefined()
        const operation = spec.paths[path!]![step.method.toLowerCase()]?.operationId
        if (!operation) throw new Error(`no operation for ${step.method} ${step.path}`)
        if (call.method === "call") expect(operation).toBe(String(call.args!.operation))
        else expect(method.operations).toContain(operation)
      }
    }
  })
}
