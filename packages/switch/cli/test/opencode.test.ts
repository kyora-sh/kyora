import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { join, sep } from "node:path"
import { useMachine } from "./support/machine"
import { startVendor } from "./support/vendor"

const m = useMachine()

const OTHERS = {
  openai: { type: "oauth", refresh: "r", access: "a", expires: 1789000000000, accountId: "acct-1" },
  "zai-coding-plan": { type: "api", key: "zai-test-key" },
}
const go = (key: string) => ({ type: "api", key })
const named = (key: string) => `key …${key.slice(-4)} #${createHash("sha256").update(key).digest("hex").slice(0, 8)}`
const authPath = () => join(m.env.XDG_DATA_HOME!, "opencode", "auth.json")
const writeAuth = (auth: object) => m.write(authPath(), JSON.stringify(auth, null, 2))
const slotFile = (auth: object) => `${JSON.stringify(auth, null, 2)}\n`
const putSlot = (name: string, auth: Record<string, { key: string }>, plan: string) => m.putSlot("opencode", name, { account: named(Object.values(auth)[0]!.key), plan }, { "auth.json": slotFile(auth) })
const NOT_LOGGED_IN = "OpenCode is not logged in: run `opencode auth login` and pick OpenCode Go"

test("the login is read from XDG_DATA_HOME, else from ~/.local/share, and doctor says when OPENCODE_AUTH_CONTENT replaces it", async () => {
  m.write(m.at("elsewhere", "opencode", "auth.json"), { "opencode-go": go("sk-go-key-1234") })
  const moved = await m.runWith({ XDG_DATA_HOME: m.at("elsewhere"), OPENCODE_AUTH_CONTENT: "{}" }, "doctor")
  expect(moved.code).toBe(0)
  expect(moved.out).toContain(
    `\nopencode: OpenCode\n  ${m.at("elsewhere", "opencode", "auth.json")}\n  OPENCODE_AUTH_CONTENT is set, so opencode reads that instead of the file\n  status:  ${named("sk-go-key-1234")} · Go\n  running: no\n  slots:   0\n`,
  )
  const home = await m.runWith({ XDG_DATA_HOME: undefined }, "doctor")
  expect(home.out).toContain(`\nopencode: OpenCode\n  ${join(m.env.HOME!, ".local", "share", "opencode", "auth.json")}\n  status:  not logged in: run \`opencode auth login\` and pick OpenCode Go\n`)
})

test("without auth.json, or with only other providers in it, there is no login to save", async () => {
  expect(await m.run("opencode", "save", "work")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${NOT_LOGGED_IN}\n` })
  writeAuth(OTHERS)
  expect(await m.run("opencode", "save", "work")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${NOT_LOGGED_IN}\n` })
})

test("save takes only the Go and Zen entries, Go first whatever order the file has, named by the Go key", async () => {
  writeAuth({ opencode: go("sk-zen-key-9999"), ...OTHERS, "opencode-go": go("sk-go-key-1234") })
  expect(await m.run("opencode", "save", "work")).toMatchObject({ code: 0, out: `saved opencode "work": ${named("sk-go-key-1234")} · Go + Zen\n  ${m.slot("opencode", "work")}\n`, err: "" })
  expect(m.json(m.slot("opencode", "work", "slot.json")).identity).toEqual({ account: named("sk-go-key-1234"), plan: "Go + Zen" })
  expect(m.read(m.slot("opencode", "work", "auth.json"))).toBe(slotFile({ "opencode-go": go("sk-go-key-1234"), opencode: go("sk-zen-key-9999") }))
  expect(m.mode(m.slot("opencode", "work", "auth.json"))).toBe(0o600)
})

test("an auth.json that is not a JSON object is reported, never skipped", async () => {
  for (const [text, problem] of [["{not json", "is not valid JSON"], ["[1]", "is not a JSON object"]] as const) {
    m.write(authPath(), text)
    expect(await m.run("opencode", "save", "work")).toMatchObject({ code: 2, out: "", err: `[kyora-switch] ${authPath()} ${problem}\n` })
  }
})

test("load swaps the Go key and leaves every other provider untouched, at 0600", async () => {
  putSlot("work", { "opencode-go": go("sk-go-work-0001") }, "Go")
  m.write(authPath(), JSON.stringify({ ...OTHERS, "opencode-go": go("sk-go-home-0002") }), 0o644)
  const loaded = await m.run("opencode", "load", "work")
  expect(loaded).toMatchObject({ code: 0, out: `opencode → "work": ${named("sk-go-work-0001")} · Go\n` })
  expect(loaded.err).toStartWith(`[kyora-switch] the login you just replaced (${named("sk-go-home-0002")} · Go) was in no slot; it is in ${m.slot("backups", "opencode")}${sep}`)
  expect(m.read(authPath())).toBe(JSON.stringify({ ...OTHERS, "opencode-go": go("sk-go-work-0001") }, null, 2))
  expect(m.mode(authPath())).toBe(0o600)
})

test("load creates auth.json when opencode has never logged in", async () => {
  putSlot("work", { "opencode-go": go("sk-go-work-0001") }, "Go")
  expect(await m.run("opencode", "load", "work")).toMatchObject({ code: 0, err: "" })
  expect(m.read(authPath())).toBe(JSON.stringify({ "opencode-go": go("sk-go-work-0001") }, null, 2))
  expect(m.mode(authPath())).toBe(0o600)
})

test("a slot with no Go or Zen entry is not loaded, and the live login stays", async () => {
  m.putSlot("opencode", "empty", {})
  m.putSlot("opencode", "others", {}, { "auth.json": OTHERS })
  const live = JSON.stringify({ ...OTHERS, "opencode-go": go("sk-go-home-0002") })
  m.write(authPath(), live)
  for (const name of ["empty", "others"]) {
    const refused = await m.run("opencode", "load", name)
    expect(refused).toMatchObject({ code: 2, out: "" })
    expect(refused.err.replace(/(backups[\\/]opencode[\\/])\S+/, "$1<stamp>")).toBe(`[kyora-switch] the login you just replaced (${named("sk-go-home-0002")} · Go) was in no slot; it is in ${m.slot("backups", "opencode")}${sep}<stamp>\n[kyora-switch] slot has no OpenCode credentials\n`)
    expect(m.read(authPath())).toBe(live)
  }
})

test("load drops a Zen entry that is the outgoing login's own key", async () => {
  putSlot("home", { "opencode-go": go("sk-go-home-0002") }, "Go")
  writeAuth({ ...OTHERS, "opencode-go": go("sk-shared-0001"), opencode: go("sk-shared-0001") })
  expect((await m.run("opencode", "load", "home")).code).toBe(0)
  expect(m.read(authPath())).toBe(JSON.stringify({ ...OTHERS, "opencode-go": go("sk-go-home-0002") }, null, 2))
})

test("load keeps a Zen key that is a separate credential from the outgoing Go key", async () => {
  putSlot("home", { "opencode-go": go("sk-go-home-0002") }, "Go")
  writeAuth({ "opencode-go": go("sk-go-work-0001"), opencode: go("sk-zen-own-0003") })
  expect((await m.run("opencode", "load", "home")).code).toBe(0)
  expect(m.read(authPath())).toBe(JSON.stringify({ "opencode-go": go("sk-go-home-0002"), opencode: go("sk-zen-own-0003") }, null, 2))
})

test("load replaces a Go-only login with a Zen-only slot", async () => {
  putSlot("zen", { opencode: go("sk-zen-home-0004") }, "Zen")
  writeAuth({ ...OTHERS, "opencode-go": go("sk-go-work-0001") })
  expect((await m.run("opencode", "load", "zen")).out).toBe(`opencode → "zen": ${named("sk-zen-home-0004")} · Zen\n`)
  expect(m.read(authPath())).toBe(JSON.stringify({ ...OTHERS, opencode: go("sk-zen-home-0004") }, null, 2))
})

test("clear removes only the Go and Zen entries", async () => {
  m.write(authPath(), JSON.stringify({ ...OTHERS, "opencode-go": go("sk-go-work-0001"), opencode: go("sk-zen-0003") }), 0o644)
  const cleared = await m.run("opencode", "clear")
  expect(cleared).toMatchObject({
    code: 0,
    out: `opencode signed out locally: ${named("sk-go-work-0001")} · Go + Zen\n  the account keeps its session, so a saved slot still loads; run \`opencode auth login\` and pick OpenCode Go for another one\n`,
  })
  expect(cleared.err).toStartWith(`[kyora-switch] ${named("sk-go-work-0001")} · Go + Zen was in no slot; it is in ${m.slot("backups", "opencode")}${sep}`)
  expect(m.read(authPath())).toBe(JSON.stringify(OTHERS, null, 2))
  expect(m.mode(authPath())).toBe(0o600)
  expect((await m.run("opencode", "sync")).out).toBe("opencode not logged in: nothing to sync\n")
})

test("clear with nothing to remove leaves the file alone, and never creates it", async () => {
  const nothing = { code: 0, out: "opencode is already signed out: run `opencode auth login` and pick OpenCode Go\n", err: "" }
  expect(await m.run("opencode", "clear")).toMatchObject(nothing)
  expect(m.exists(authPath())).toBe(false)

  m.write(authPath(), JSON.stringify(OTHERS))
  expect(await m.run("opencode", "clear")).toMatchObject(nothing)
  expect(m.read(authPath())).toBe(JSON.stringify(OTHERS))
})

test("usage asks the Go usage route with the slot's own key, and has nothing to ask for Zen", async () => {
  const hour = 3_600_000
  const at = (ms: number) => new Date(ms).toISOString()
  const resets = [Date.now() + 3 * hour + 20_000, Date.now() + 50 * hour, Date.now() + 500 * hour]
  const vendor = startVendor(() => Response.json({
    usage: {
      rolling: { status: "ok", percent: 20, resetsAt: at(resets[0]!) },
      weekly: { status: "ok", percent: 55, resetsAt: at(resets[1]!) },
      monthly: { status: "ok", percent: 30, resetsAt: at(resets[2]!) },
    },
  }))
  try {
    m.env.KYORA_OPENCODE_USAGE_URL = `${vendor.url}/usage`
    putSlot("both", { "opencode-go": go("sk-go-work-0001"), opencode: go("sk-zen-0003") }, "Go + Zen")
    putSlot("zen", { opencode: go("sk-zen-0003") }, "Zen")
    const { opencode } = JSON.parse((await m.run("opencode", "usage", "--json")).out)
    expect(opencode).toEqual([
      {
        provider: "opencode",
        slot: "both",
        account: `${named("sk-go-work-0001")} · Go + Zen`,
        live: false,
        quota: {
          remainingPct: 45,
          detail: "5h 20% used · weekly 55% used · monthly 30% used",
          windows: [{ label: "5h", usedPct: 20, resetsAt: resets[0] }, { label: "weekly", usedPct: 55, resetsAt: resets[1] }, { label: "monthly", usedPct: 30, resetsAt: resets[2] }],
        },
      },
      { provider: "opencode", slot: "zen", account: `${named("sk-zen-0003")} · Zen`, live: false, quota: null },
    ])
    expect(vendor.seen).toHaveLength(1)
    expect(vendor.seen[0]).toMatchObject({ method: "GET", path: "/usage", body: "", headers: { authorization: "Bearer sk-go-work-0001", accept: "application/json", "user-agent": "kyora-usage" } })

    expect((await m.run("opencode", "usage")).out).toBe([
      `  both  ${named("sk-go-work-0001")} · Go + Zen`,
      "        45% left   5h 20% used, resets in 3h · weekly 55% used, resets in 2d · monthly 30% used, resets in 21d",
      `  zen   ${named("sk-zen-0003")} · Zen`,
      "        no quota reported; only a key with an OpenCode Go subscription has windows, Zen is pay-as-you-go",
      "",
    ].join("\n"))
  } finally {
    vendor.stop()
  }
})

test("an unchanged login syncs as already current: a rotated sibling provider does not dirty the slot", async () => {
  writeAuth({ ...OTHERS, "opencode-go": go("sk-go-work-0001") })
  await m.run("opencode", "save", "work")
  const files = ["slot.json", "auth.json"].map((file) => m.read(m.slot("opencode", "work", file)))
  writeAuth({ ...OTHERS, openai: { ...OTHERS.openai, access: "rotated" }, "opencode-go": go("sk-go-work-0001") })
  expect(await m.run("opencode", "sync")).toMatchObject({ code: 0, out: `opencode already current: ${named("sk-go-work-0001")} · Go\n`, err: "" })
  expect(["slot.json", "auth.json"].map((file) => m.read(m.slot("opencode", "work", file)))).toEqual(files)
})

test("both accounts survive a switch there and back", async () => {
  writeAuth({ ...OTHERS, "opencode-go": go("sk-go-work-0001") })
  await m.run("opencode", "save", "work")
  writeAuth({ ...OTHERS, "opencode-go": go("sk-go-home-0002") })
  await m.run("opencode", "save", "private")

  expect(await m.run("opencode", "load", "work")).toMatchObject({ code: 0, err: "" })
  expect(m.json(authPath())["opencode-go"]).toEqual(go("sk-go-work-0001"))
  expect((await m.run("opencode", "list")).out).toBe(`private  ${named("sk-go-home-0002")} · Go\nwork     ${named("sk-go-work-0001")} · Go  (active)\n`)

  expect(await m.run("opencode", "load", "private")).toMatchObject({ code: 0, err: "" })
  expect(m.read(authPath())).toBe(JSON.stringify({ ...OTHERS, "opencode-go": go("sk-go-home-0002") }, null, 2))
})
