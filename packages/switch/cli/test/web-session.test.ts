import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { PROGRAM } from "./support/command"
import { keychainTest, useMachine } from "./support/machine"
import { apiKey, inAnHour, logIntoMuse, meta, putMuseSlot, putWebSession, usePortal, webSession, webSessionFile } from "./support/muse"

/** the browser session `muse web-login` stored for a slot (web-login.test.ts): what is sent of it, and where it goes with its slot */

const REMOVED = { code: 0, out: 'muse "job" web session removed\n', err: "" }
const NONE = { code: 0, out: 'muse "job" has no web session\n', err: "" }

describe("in a private file outside the slot", () => {
  const m = useMachine()
  const portal = usePortal(m)

  test("the Cookie header follows domain, path and expiry as the browser's would", async () => {
    putMuseSlot(m, "work", apiKey("fake-key"))
    const cookie = (name: string, extra: object) => ({ name, value: "1", domain: "dev.meta.ai", path: "/", ...extra })
    putWebSession(m, "work", webSession({
      cookies: [
        cookie("llama_dev_sess", { expires: inAnHour() }),
        cookie("wide", { domain: ".meta.ai", secure: true }),
        cookie("apex", { domain: "meta.ai" }),
        cookie("sibling", { domain: "other.meta.ai" }),
        cookie("lapsed", { expires: Math.floor(Date.now() / 1000) - 1 }),
        cookie("portal", { path: "/api/portal" }),
        cookie("slash", { path: "/api/portal/" }),
        cookie("partial", { path: "/api/portal/team" }),
        cookie("team", { path: "/api/portal/teams/1" }),
      ],
    }))
    expect((await m.run("muse", "usage")).out).toContain("70% left")
    expect(portal.asked()).toEqual([
      "/api/portal/teams cookie llama_dev_sess=1; wide=1; portal=1; slash=1",
      "/api/portal/teams/1/subscription-quota cookie llama_dev_sess=1; wide=1; portal=1; slash=1; team=1",
    ])
  })

  test("a session counts only while its session cookie would be sent where the quota is read", async () => {
    putMuseSlot(m, "work", meta("work@acme.dev", "work", { expires_at: 1 }))
    const [session, datr] = webSession().cookies
    const shown = async (cookies: object[]) => {
      putWebSession(m, "work", webSession({ cookies }))
      const [row] = JSON.parse((await m.run("muse", "usage", "--json")).out).muse
      return row.unavailable ?? row.quota.remainingPct
    }
    const expired = `web session expired: run \`${PROGRAM} muse web-login work\``
    for (const cookies of [[], [datr!], [{ ...session, expires: 1 }], [{ ...session, path: "/elsewhere" }], [{ ...session, path: "/api/portal/teams/1" }]]) expect(await shown(cookies)).toBe(expired)
    expect(portal.asked()).toEqual([])
    expect(await shown([{ ...session, path: "/api/portal/teams" }])).toBe(70)
    // with the team set, only its own path is asked
    expect((await m.run("muse", "team", "work", "1")).code).toBe(0)
    expect(await shown([{ ...session, path: "/api/portal/teams/1" }])).toBe(70)
  })

  test("a file that is no session counts as none, and cookies of another shape are skipped", async () => {
    putMuseSlot(m, "work", apiKey("fake-key"))
    for (const text of ["{not json", "", "{}", '{"cookies":"x"}']) {
      m.write(webSessionFile(m, "work"), text)
      expect(JSON.parse((await m.run("muse", "usage", "--json")).out).muse[0].unavailable).toStartWith("this slot is an API key")
    }
    const { cookies } = webSession()
    putWebSession(m, "work", { cookies: [null, { name: "pathless", value: "1", domain: ".meta.ai" }, ...cookies] })
    expect((await m.run("muse", "usage")).out).toContain("70% left")
    expect(portal.asked()[0]).toBe("/api/portal/teams cookie llama_dev_sess=fake-web-session; datr=fake-datr")
  })

  test("a rename moves it, dropping one left behind under the new name; web-logout and rm delete it", async () => {
    for (const slot of ["work", "spare"]) putMuseSlot(m, slot, apiKey(`fake-key-${slot}`))
    const session = m.read(putWebSession(m, "work"))
    for (const slot of ["job", "stale"]) putWebSession(m, slot, webSession({ userAgent: "Stale/1.0" }))
    expect((await m.run("muse", "rename", "work", "job")).code).toBe(0)
    expect(existsSync(webSessionFile(m, "work"))).toBe(false)
    expect(m.read(webSessionFile(m, "job"))).toBe(session)
    expect(m.mode(webSessionFile(m, "job"))).toBe(0o600)
    // also when the slot has none of its own
    expect((await m.run("muse", "rename", "spare", "stale")).code).toBe(0)
    expect(existsSync(webSessionFile(m, "stale"))).toBe(false)

    expect(await m.run("muse", "web-logout", "job")).toMatchObject(REMOVED)
    expect(existsSync(webSessionFile(m, "job"))).toBe(false)
    expect(await m.run("muse", "web-logout", "job")).toMatchObject(NONE)
    putWebSession(m, "job")
    expect((await m.run("muse", "rm", "job", "--yes")).code).toBe(0)
    expect(existsSync(webSessionFile(m, "job"))).toBe(false)
    // one whose slot is gone can still be removed
    putWebSession(m, "job")
    expect(await m.run("muse", "web-logout", "job")).toMatchObject(REMOVED)
  })
})

describe("in the macOS keychain", () => {
  const m = useMachine({ keychain: true })
  usePortal(m)
  const service = (slot: string) => `kyora-switch.muse-web.${slot}`
  const item = (slot: string) => m.keychainItem(service(slot))

  keychainTest("usage reads it there first, else from the file", async () => {
    putMuseSlot(m, "work", apiKey("fake-key"))
    m.setKeychainItem(service("work"), JSON.stringify(webSession()))
    putWebSession(m, "work", webSession({ cookies: [] }))
    expect((await m.run("muse", "usage")).out).toContain("70% left")
    m.setKeychainItem(service("work"), null)
    expect((await m.run("muse", "usage")).out).toContain("web session expired")
  })

  keychainTest("a rename moves it, in the keychain or the file; web-logout, rm and a save of another account delete it", async () => {
    for (const slot of ["small", "large"]) putMuseSlot(m, slot, meta(`${slot}@acme.dev`, slot))
    const small = JSON.stringify(webSession())
    const large = m.read(putWebSession(m, "large", webSession({ userAgent: "v".repeat(4096) })))
    m.setKeychainItem(service("small"), small)
    m.setKeychainItem(service("job"), "stale")
    expect((await m.run("muse", "rename", "small", "job")).code).toBe(0)
    expect((await m.run("muse", "rename", "large", "spare")).code).toBe(0)
    expect(m.json("keychain.json")).toEqual({ [`${service("job")}/${m.env.USER}`]: small })
    expect(existsSync(webSessionFile(m, "large"))).toBe(false)
    expect(m.read(webSessionFile(m, "spare"))).toBe(large)

    expect(await m.run("muse", "web-logout", "job")).toMatchObject(REMOVED)
    expect(await m.run("muse", "web-logout", "job")).toMatchObject(NONE)
    expect((await m.run("muse", "rm", "spare", "--yes")).code).toBe(0)
    expect(existsSync(webSessionFile(m, "spare"))).toBe(false)

    m.setKeychainItem(service("job"), small)
    logIntoMuse(m, meta("other@home.example", "other"))
    expect((await m.run("muse", "save", "job")).err).toBe('[kyora-switch] dropped "job"\'s web session: it belonged to the slot\'s previous account\n')
    expect(item("job")).toBeUndefined()
  })
})
