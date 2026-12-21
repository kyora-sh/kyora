import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { VmsClient } from "./api"
import { LEGACY_CLOUD_URL } from "./client-config"
import { DEFAULT_URL, loadConfig } from "./config"
import { saveLogin } from "./credentials"
import { tempDir } from "../test/support/fixtures"

const STORED = "kyora_unit_2222222222222222222222222222222222"

let home: string
let cwd: string

beforeEach(async () => {
  home = await tempDir("config")
  cwd = join(home, "project")
  await mkdir(cwd)
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const env = (extra: Record<string, string | undefined> = {}) => ({ HOME: home, ...extra })
const credentials = () => join(home, ".config", "kyora", "credentials.json")

const login = (url: string, token = STORED) => saveLogin(credentials(), new URL(url).origin, { token, login: "octo", url })

describe("which server and which credential", () => {
  test("both cloud URLs are platform without a key or a health probe", async () => {
    const fetcher = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected health probe"))
    try {
      for (const url of [undefined, "https://cloud.kyora.sh"]) {
        const config = await loadConfig(env({ KYORA_VMS_URL: url }), cwd)
        expect(config.url).toBe(url ?? DEFAULT_URL)
        expect(await new VmsClient(config).kind()).toBe("platform")
      }
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      fetcher.mockRestore()
    }
  })

  test("a cloud login carries over between api.kyora.sh and cloud.kyora.sh", async () => {
    const legacy = env({ KYORA_VMS_URL: LEGACY_CLOUD_URL })
    for (const [from, to] of [[LEGACY_CLOUD_URL, env()], [DEFAULT_URL, legacy]] as const) {
      await rm(credentials(), { force: true })
      await login(from)
      expect((await loadConfig(to, cwd)).key).toBe(STORED)
    }
    expect((await loadConfig(env({ KYORA_VMS_URL: `${DEFAULT_URL}:8443` }), cwd)).key).toBeNull()
  })
})
