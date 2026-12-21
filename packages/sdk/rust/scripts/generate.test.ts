import { expect, test } from "bun:test"
import { generate } from "./generate"

const source = await Bun.file(import.meta.dir + "/../../typescript/openapi.yaml").text()

test("the committed bindings match the API", async () => {
  expect(generate(source)).toBe(await Bun.file(import.meta.dir + "/../src/wire.rs").text())
})

test("server, method, enum and error changes flow through generation", () => {
  const spec = Bun.YAML.parse(source) as {
    servers: { url: string }[]
    paths: Record<string, unknown>
    components: { schemas: Record<string, unknown> }
    "x-kyora-error-codes": Record<string, unknown>
  }
  spec.servers = [{ url: "https://example.org" }]
  spec.paths["/test"] = { post: { operationId: "testOperation", responses: { 204: {} } } }
  spec.components.schemas.TestStatus = { type: "string", enum: ["ok"] }
  spec["x-kyora-error-codes"].test_error = { status: [400, 503], class: "transient", retryable: [503] }
  const output = generate(JSON.stringify(spec))
  expect(output).toContain('DEFAULT_BASE_URL: &str = "https://example.org"')
  expect(output).toContain('id: "testOperation", method: "POST", path: "/test"')
  expect(output).toContain("pub type TestStatus = String")
  expect(output).toMatch(/pub struct ExecFrame \{[^}]*pub from: Option<Value>/)
  expect(output).toContain('code: "test_error", statuses: &[400,503], class: Class::Transient, retryable: Retryable::Statuses(&[503])')
})
