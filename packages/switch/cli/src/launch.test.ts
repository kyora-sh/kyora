import { expect, test } from "bun:test"
import { join } from "node:path"

// Bun reads a .env and a bunfig.toml (whose `preload` runs code first) from the user's directory unless the shebang says not to
test("the shebang keeps a directory's .env and bunfig.toml out of the CLI", async () => {
  expect((await Bun.file(join(import.meta.dir, "index.ts")).text()).split("\n")[0]).toBe("#!/usr/bin/env -S bun --no-env-file --config=/dev/null")
})
