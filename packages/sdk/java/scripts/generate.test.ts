import { expect, test } from "bun:test"
import { generate } from "./generate.js"

const spec = (schemas: object) =>
  JSON.stringify({ info: { version: "1" }, servers: [{ url: "https://api.example.com" }], paths: {}, components: { schemas, parameters: {} }, "x-kyora-error-codes": {} })
const object = (properties: object, required: string[] = []) => ({ type: "object", properties, required })

test("a keyword the generator does not know is refused", () => {
  expect(() => generate(spec({ Thing: { ...object({ id: { type: "string" } }), if: {} } }))).toThrow("unsupported keyword if")
})

test("a property Java can't name is refused until it has a name", () => {
  expect(() => generate(spec({ Thing: object({ class: { type: "string" } }) }))).toThrow("class: needs a Java name")
})

test("required, optional and nullable fields differ", () => {
  const text = generate(spec({ Thing: object({ a: { type: "integer" }, b: { type: "integer" }, c: { type: ["integer", "null"] } }, ["a", "c"]) }))["model/Thing.java"]
  expect(text).toContain("public long a()")
  expect(text).toContain("public Optional<Long> b()")
  expect(text).toContain("public Optional<Long> c()")
  expect(text).toContain("public Builder b(long value)")
  expect(text).toContain("public Builder c(Long value)")
})

test("integer constants and enums keep their declared type", () => {
  const text = generate(spec({ Thing: object({
    size: { type: "integer", const: 42 },
    limit: { type: ["integer", "null"], const: 10 },
    mode: { type: "integer", enum: [256, 288] },
  }, ["size"]) }))["model/Thing.java"]
  expect(text).toContain("public long size()")
  expect(text).toContain("public Builder size(long value)")
  expect(text).toContain("public Builder limit(Long value)")
  expect(text).toContain("public Builder mode(long value)")
})

test("a union of objects is one model that requires only what every variant requires", () => {
  const text = generate(spec({
    Thing: { oneOf: [object({ type: { const: "x" }, name: { type: "string" } }, ["type", "name"]), object({ type: { const: "y" } }, ["type"])] },
  }))["model/Thing.java"]
  expect(text).toContain("public Type type()")
  expect(text).toContain("public Optional<String> name()")
})

test("a value more in an inline enum keeps the shared type and is a constant of it", () => {
  const network = (...values: string[]) => ({ type: "string", enum: values })
  const files = generate(spec({ NetworkMode: network("none", "open"), CreateSandboxRequest: object({ network: network("none", "open", "local") }) }))
  expect(files["model/CreateSandboxRequest.java"]).toContain("public Builder network(NetworkMode value)")
  expect(files["model/NetworkMode.java"]).toContain('LOCAL = new NetworkMode("local")')
})

test("two enums that happen to be equal stay two types", () => {
  const text = generate(spec({ Mode: { type: "string", enum: ["a"] }, Thing: object({ kind: { type: "string", enum: ["a"] } }) }))["model/Thing.java"]
  expect(text).toContain("public Optional<Kind> kind()")
})

test("a deprecated field keeps its members", () => {
  const text = generate(spec({ Thing: object({ name: { type: "string", deprecated: true } }) }))["model/Thing.java"]
  expect(text).toContain("    @Deprecated\n    public Optional<String> name()")
  expect(text).toContain("        @Deprecated\n        public Builder name(String value)")
})
