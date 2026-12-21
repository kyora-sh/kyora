import { expect, test } from "bun:test"
import { generate } from "./generate"

const source = await Bun.file(import.meta.dir + "/../../typescript/openapi.yaml").text()

test("generated SDK tracks the API document", async () => {
  for (const [path, code] of Object.entries(generate(source))) {
    expect(code).toBe(await Bun.file(import.meta.dir + "/../" + path).text())
  }
})

test("unknown wire enum values stay representable and unsupported schema types fail generation", () => {
  const spec = Bun.YAML.parse(source) as { components: { schemas: Record<string, unknown> } }
  spec.components.schemas.Example = { type: "string", enum: ["one", "two"] }
  expect(generate(JSON.stringify(spec))["generated.go"]).toContain("type Example string")
  spec.components.schemas.Example = { type: "unknown" }
  expect(() => generate(JSON.stringify(spec))).toThrow("Example: unsupported type unknown")
})
