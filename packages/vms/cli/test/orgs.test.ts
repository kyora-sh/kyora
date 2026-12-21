import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cli, write } from "./support/fixtures"

const PERSONAL = "kyora_personal_000000000000000000000000000000"
const MINTED = "kyora_orgtoken_11111111111111111111111111111"

const sent: Array<string | null> = []
let home: string
let server: ReturnType<typeof Bun.serve>
let minted: Array<{ org: string; auth: string | null; name: unknown }>

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "kyora-vms-test-orgs-"))
  minted = []
  sent.length = 0
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const url = new URL(request.url)
      const auth = request.headers.get("authorization")
      if (url.pathname === "/v1/me") {
        sent.push(auth)
        return Response.json(auth === "Bearer " + MINTED ? { kind: "org", login: "acme" } : { login: "alice" })
      }
      const acme = { id: "usr_acme", login: "acme", name: "Acme Inc.", role: "admin", vmsAccess: true }
      if (request.method === "GET" && url.pathname === "/v1/orgs") return Response.json({ orgs: auth === `Bearer ${MINTED}` ? [acme] : [acme, { id: "usr_globex", login: "globex", name: null, role: "member", vmsAccess: false }] })
      const match = /^\/v1\/orgs\/([^/]+)\/tokens$/.exec(url.pathname)
      if (request.method === "POST" && match) {
        if (auth !== `Bearer ${PERSONAL}`) return Response.json({ error: "forbidden", message: "personal tokens only" }, { status: 403 })
        if (match[1] !== "acme") return Response.json({ error: "not_found", message: "no such org" }, { status: 404 })
        minted.push({ org: match[1]!, auth, name: ((await request.json()) as { name?: unknown }).name })
        return Response.json({ token: MINTED, org: { id: "usr_acme", login: "acme" }, login: "acme", actor: "alice", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }, { status: 201 })
      }
      return Response.json({ error: "not_found", message: "no such route" }, { status: 404 })
    },
  })
})

afterEach(async () => {
  server.stop(true)
  await rm(home, { recursive: true, force: true })
})

const run = (...args: string[]) => cli(args, { cwd: home, env: { HOME: home, KYORA_VMS_URL: server.url.origin } })
const credentials = () => join(home, ".config/kyora/credentials.json")
const seed = (login: object) => write(home, ".config/kyora/credentials.json", JSON.stringify({ [server.url.origin]: { url: server.url.origin, ...login } }))

async function active(token: string, using: string | null) {
  const me = await run("whoami", "--json")
  expect(me.code).toBe(0)
  expect(JSON.parse(me.stdout)).toMatchObject({ url: server.url.origin, source: credentials() })
  expect(sent.at(-1)).toBe("Bearer " + token)
  expect(JSON.parse((await run("org", "ls", "--json")).stdout).using).toBe(using)
}

test("org use mints an org token with the personal one, keeps both, and switches between them", async () => {
  await seed({ token: PERSONAL, login: "alice" })
  await active(PERSONAL, null)
  expect((await run("org", "use", "acme")).code).toBe(0)
  expect(minted).toEqual([{ org: "acme", auth: "Bearer " + PERSONAL, name: expect.stringMatching(/^kyora vms on /) }])
  await active(MINTED, "acme")
  const stored = (await Bun.file(credentials()).json())[server.url.origin]
  expect(stored).toMatchObject({ token: PERSONAL, login: "alice", use: "acme", orgs: { acme: { token: MINTED, id: "usr_acme", actor: "alice" } } })
  expect((await run("org", "use", "personal")).code).toBe(0)
  await active(PERSONAL, null)
  expect((await run("org", "use", "acme")).code).toBe(0)
  expect(minted).toHaveLength(1)
  await active(MINTED, "acme")
  expect((await run("org", "use", "initech")).stderr).toContain("you aren't in an org called initech")
  const listed = await run("org", "ls")
  expect(listed.code).toBe(0)
  expect(listed.stdout.trimEnd().split("\n")).toEqual(["  personal  alice", "* acme  admin  Acme Inc.", "  globex  member  (no vms access)"])
}, 30_000)

test("an org-only login has no personal token to fall back to or mint with", async () => {
  await seed({ token: "", login: "bob", orgs: { acme: { token: MINTED, id: "usr_acme", login: "acme", actor: "bob", expiresAt: null } }, use: "acme" })
  await active(MINTED, "acme")
  expect((await run("org", "use", "personal")).stderr).toContain("there is no personal login")
  expect((await run("org", "use", "globex")).stderr).toContain("run kyora vms login --org globex")
  await seed({ token: PERSONAL, login: "bob", use: "ghost" })
  await active(PERSONAL, null)
}, 30_000)
