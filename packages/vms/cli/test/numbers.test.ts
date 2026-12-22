import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { build } from "./support/builder"
import { cli, KYORA_ENTRY, write } from "./support/fixtures"
import { env as imagesEnv, root as imagesRoot, seed, useImages } from "./support/images"
import { ID, useScenarios } from "./support/scenario"
import { cloud, env, home, kyora, linkLogin, login, slotFile, uploadsPath, useSessions, vmd } from "./support/sessions"

setDefaultTimeout(60_000)

// whole and not, ties between two shortest spellings, more digits than a double holds, and both ends of the exponents
const NAMED =
  "0 -0 -0.0 1.0 100.0 2.50 -0.5 0.1 0.30000000000000004 4.35 0.0225 1e2 1.5E+3 9e15 9000000000000000.0 9007199254740991 9007199254740992.0 9007199254740993 -9007199254740993 9223372036854775807 9223372036854775808 12345678901234567890 18446744073709551615 36893488147419103232 1e16 1.5e16 123456789012345680 1e20 123e18 999999999999999999999 1e21 8.41e21 1.5e300 1.7976931348623157e308 0.001 0.0001 0.00001 0.000012345 0.0000015 0.000001 0.0000001 1e-7 1.25e-9 9.5367431640625e-7 2.98023223876953125e-8 5e-324 2.2250738585072014e-308 1797936261978.40625 1797936261978.4063 1797936261978.46875 1099511627776.03125 2251799813685248.5 4503599627370497.5 1125899906842624.125 1125899906842624.375".split(" ")
const TIES = Array.from({ length: 256 }, (_, at) => `${2 ** 40 + at * 4_294_967_291}${String(((at % 16) * 2 + 1) / 32).slice(1)}`)
const NUMBERS = `[${[...NAMED, ...TIES].join(",")}]`
const KEYS = `"b":1,"10":2.0,"2":{"z":1e16,"0":-0},"01":4,"4294967295":5,"4294967294":6,"-1":7`
const DOCUMENT = String.raw`{"numbers":${NUMBERS},${KEYS},"empty":[{},[]],"text":"\u0001\b\f\n\r\t\u007f\u2028\"\\\/ \u00e9 \ud83d\ude00"}`

const printed = (text: string, indent?: number) => JSON.stringify(JSON.parse(text), null, indent)
const raw = (text: string, headers: Record<string, string> = {}) => new Response(text, { headers: { "content-type": "application/json", ...headers } })

const scenario = useScenarios()

describe("a server's JSON is printed as JSON.stringify prints it", () => {
  test.each([
    ["image usage", "/v1/images/usage", DOCUMENT, undefined],
    ["usage", "/v1/usage", DOCUMENT, undefined],
    ["storage usage", "/v1/usage", DOCUMENT, 2],
    ["regions", "/v1/regions", DOCUMENT, 2],
    ["nodes", "/v1/nodes", `{"nodes":[${DOCUMENT}]}`, 2],
    ["ls", "/v1/sandboxes", `{"sandboxes":[${DOCUMENT}]}`, 2],
  ] as const)("%s", async (command, path, body, indent) => {
    const { vms } = await scenario({ respond: (_request, url) => (url.pathname === path ? raw(body) : null) })
    const result = await vms(...command.split(" "), "--json")
    expect(result).toEqual({ code: 0, stdout: `${printed(body, indent)}\n`, stderr: "" })
  })

  test("top", async () => {
    const vm = `{"id":"${ID}","name":"otter","region":"eu","vcpus":2.0,"memoryMb":2048.0,"diskGb":1e16,"sample":null,"n":${NUMBERS},${KEYS}}`
    const { kyora } = await scenario({ intercept: () => raw(`{"account":"a","at":1.0,"sandboxes":[${vm}]}`) })
    const rates = { cpuPercent: null, memoryUsedMb: null, netRxPerSecond: null, netTxPerSecond: null }
    const result = await kyora("top", "--json")
    expect(result).toEqual({ code: 0, stdout: `${JSON.stringify([{ ...JSON.parse(vm), ...rates }], null, 2)}\n`, stderr: "" })
  })

  test("exec's first event, with the history id of the answer", async () => {
    const history = "r_AbCdEfGh-_123456"
    const started = `{"type":"started","id":"${"a".repeat(32)}","resumable":true,"n":${NUMBERS},${KEYS}}`
    const { vms } = await scenario({ exec: () => raw(`${started}\n{"type":"exit","code":0}\n`, { "x-kyora-exec-history": history }) })
    const created = await vms("create")
    const result = await vms("exec", created.stdout.trim(), "--json", "--", "true")
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout.split("\n")[0]).toBe(JSON.stringify({ ...JSON.parse(started), historyId: history }))
  })

  test("run's sandbox event", async () => {
    let answered = ""
    const { vms } = await scenario({
      respond: async (request, url) => {
        if (request.method !== "POST" || url.pathname !== "/v1/sandboxes" || request.headers.has("x-asked-again")) return null
        const headers = new Headers(request.headers)
        headers.set("x-asked-again", "1")
        const answer = await fetch(url, { method: "POST", headers, body: await request.text() })
        answered = (await answer.text()).replace("{", `{"n":${NUMBERS},${KEYS},`)
        return new Response(answered, { status: answer.status, headers: { "content-type": "application/json" } })
      },
    })
    const result = await vms("run", "--json", "--", "true")
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout.split("\n").find((line) => line.startsWith('{"2":'))).toBe(JSON.stringify({ type: "sandbox", ...JSON.parse(answered) }))
  })
})

describe("a server's number inside text", () => {
  const sandbox = `{"id":"${ID}","name":"otter","region":"eu","sample":null,"status":"running","network":"none","vcpus":2.0,"memoryMb":2048.0,"diskGb":1e16,"expiresAt":null,"createdAt":"2026-12-01T00:00:00.000Z"}`

  test("in tables and messages", async () => {
    const answers: Record<string, string> = {
      "GET /v1/sandboxes": `{"account":"a","at":1.0,"sandboxes":[${sandbox}]}`,
      [`PATCH /v1/sandboxes/${ID}`]: sandbox,
      [`GET /v1/sandboxes/${ID}`]: sandbox,
      [`POST /v1/sandboxes/${ID}/computer`]: `{"content":[],"cursor":{"x":640.0,"y":0.0000015}}`,
      "POST /v1/images/build": `{"builds":[{"machine":"m1","accepted":false,"error":{"b":1e16,"2":2.0}}]}`,
      "GET /v1/images/usage": `{"month":"2026-12","storedBytes":1.0,"gbMonths":0.00005,"usd":0.03125,"images":3.0,"rate":1797936261978.40625}`,
      "GET /v1/usage": `{"storage":{"month":"2026-12","meteredThrough":null,"total":{"usd":0.125},"regions":[{"region":"eu","gbMonths":0.0625,"classA":9007199254740993,"classB":12.0,"usd":0.375}],"cap":{"usedBytes":999.5,"bytes":5e9}}}`,
    }
    const { vms, kyora } = await scenario({
      respond: (request, url) => {
        const body = answers[`${request.method} ${url.pathname}`]
        return body === undefined ? null : raw(body)
      },
    })
    const said = async (...args: string[]) => {
      const result = await vms(...args)
      expect(result.code, result.stderr).toBe(0)
      return result.stdout
    }
    expect(await said("ls")).toMatch(/ 2\/2G +none /)
    const top = await kyora("top")
    expect(top.stdout, top.stderr).toMatch(/ 1 VMs \| 2 vCPUs \|[^]* 2c\/2\.0G /)
    expect(await said("resize", ID, "--disk", "40G")).toBe(`${ID}: 10000000000000000G disk\n`)
    expect(await said("computer", ID, "cursor_position")).toBe("640 0.0000015\n")
    expect(await said("image", "usage")).toBe("2026-12: 1 B stored in 3 image(s), 0.0001 GB-months so far, $0.0313 at $1797936261978.4062/GB-month\n")
    expect(await vms("images", "build", "full", "--all")).toEqual({ code: 125, stdout: 'm1: {"2":2,"b":10000000000000000}\n', stderr: "" })
    expect(await said("storage", "usage")).toBe(
      "storage, 2026-12 (no usage recorded yet): $0.13\n  eu\t0.063 GB-months\t9007199254740992 writes and lists\t12 reads\t$0.38\ncap: 999.5 B of 5.0 GB\n",
    )
  })
})

test("a request's body is the text JSON.stringify makes", async () => {
  const sent: (string | null)[][] = []
  const { vms } = await scenario({
    respond: async (request, url) => {
      if (request.method !== "POST") return url.pathname === `/v1/sandboxes/${ID}` ? raw(`{"id":"${ID}"}`) : null
      sent.push([url.pathname, request.headers.get("content-type"), await request.text()])
      return raw("{}")
    },
  })
  const computer = (...args: string[]) => vms("computer", ID, ...args)
  await computer("wait", "0.00000150")
  await computer("wait", "1797936261978.40625")
  await computer("zoom", "0", "0", "9007199254740993", "10000000000000000000000", "--scale", "0.30000000000000004")
  await vms("tokens", "create", "ci", "--scope", "vms", "--label", "b=1", "--label", "10=x", "--label", "2=\u00e9\u007f\"\\", "--expires", "never")
  await vms("storage", "presign", "assets", "a.bin", "--put", "--length", "9007199254740991")
  const at = `/v1/sandboxes/${ID}/computer`
  const json = "application/json"
  expect(sent).toEqual([
    [at, json, '{"action":"wait","duration":0.0000015}'],
    [at, json, '{"action":"wait","duration":1797936261978.4062}'],
    [at, json, '{"action":"zoom","region":[0,0,9007199254740992,1e+22],"scale":0.30000000000000004}'],
    ["/v1/tokens", json, expect.stringContaining('"labels":{"2":"\u00e9\u007f\\"\\\\","10":"x","b":"1"}')],
    ["/v1/storage/buckets/assets/presign", json, expect.stringContaining('"contentLength":9007199254740991')],
  ])
})

describe("images", () => {
  useImages()

  test("a spec goes up, and is keyed, as JSON.stringify writes it", async () => {
    await write(imagesRoot, "kyora.image.json", `{"name":"platform","base":"default","rustup":{"n":${NUMBERS}}}`)
    const { code, stderr, staged } = await build()
    expect(code, stderr).toBe(0)
    const spec = staged!.uploaded.get("spec.json")!
    expect(spec).toBe(`${printed(spec, 2)}\n`)
    expect(printed(spec)).toContain(`"rustup":{"n":${printed(NUMBERS)}}`)
    const listed = await cli(["image", "versions", "platform", "--json"], { cwd: imagesRoot, env: imagesEnv() })
    expect(JSON.parse(listed.stdout).versions[0].specKey).toBe(staged!.key)
  })

  test("a refused value is shown as JSON.stringify writes it", async () => {
    const wrong = `["jq",1.0,1e16,1e-7,-0.0,1797936261978.40625,9007199254740993,{"b":1,"2":0.000001}]`
    await write(imagesRoot, "kyora.image.json", `{"name":3.0,"base":2.0,"apt":${wrong},"node":24.0,"build":{"timeout":1e7}}`)
    const { code, stderr } = await cli(["image", "build"], { cwd: imagesRoot, env: imagesEnv() })
    expect(code).toBe(2)
    for (const [at, value] of (JSON.parse(wrong) as unknown[]).entries()) if (at > 0) expect(stderr).toContain(`apt[${at}]: must be a package name, or name=version: ${JSON.stringify(value)}\n`)
    expect(stderr).toMatch(/name: must be .*: 3\n/)
    expect(stderr).toMatch(/base: must name .*: 2\n/)
    expect(stderr).toMatch(/node: must be .*: 24\n/)
  })

  test("a lock keeps the other pins as they were", async () => {
    seed(2)
    const path = join(imagesRoot, "kyora.image.lock")
    await write(imagesRoot, "kyora.image.json", '{"name":"platform","base":"default"}')
    await write(imagesRoot, "kyora.image.lock", `{"lockVersion":1.0,"images":{"other":{"ref":"other@1","version":1.0,"n":${NUMBERS},${KEYS}}}}`)
    const result = await cli(["image", "lock"], { cwd: imagesRoot, env: imagesEnv() })
    expect(result.code, result.stderr).toBe(0)
    const lock = await readFile(path, "utf8")
    expect(lock).toBe(`${printed(lock, 2)}\n`)
    expect(printed(lock)).toContain(`"n":${printed(NUMBERS)}`)
  })
})

test("a login file keeps the fields it does not know as they were", async () => {
  const { server, cwd } = await scenario()
  const path = ".config/kyora/credentials.json"
  const other = `{"url":"https://other.example","token":"t","n":${NUMBERS},${KEYS}}`
  await write(cwd, path, `{"${server.url}":{"url":"${server.url}","token":"x"},"https://other.example":${other}}`)
  const result = await cli(["logout"], { cwd, env: { HOME: cwd, KYORA_VMS_URL: server.url } })
  expect(result.code, result.stderr).toBe(0)
  expect(await readFile(join(cwd, path), "utf8")).toBe(`${printed(`{"https://other.example":${other}}`, 2)}\n`)
})

describe("files the TypeScript CLI and the one under test share", () => {
  useSessions()

  const typescript = async (args: string[]) => {
    const defined = Object.entries(env()).filter(([, value]) => value !== undefined)
    const child = Bun.spawn([process.execPath, "--no-env-file", KYORA_ENTRY, ...args], { cwd: home, env: Object.fromEntries(defined) as Record<string, string>, stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { code: await child.exited, stdout, stderr }
  }
  const tested = (args: string[]) => kyora(args, { cwd: home })

  test.each([
    ["TypeScript first", typescript, tested],
    ["TypeScript second", tested, typescript],
  ])("%s", async (_name, first, second) => {
    const tie = 1797936261978.40625
    linkLogin("work", { version: tie - 1 })
    cloud.returned = () => login("B")
    const meta = `{"name":"work","provider":"claude","identity":{"account":"a@example.com"},"createdAt":1797936261978.40625,"updatedAt":1e16,"n":${NUMBERS},${KEYS}}`
    const file = slotFile("work", "slot.json")
    await write(file, "", meta)
    await write(slotFile("work", "credentials.json"), "", login("A"))
    const creds = async (run: typeof first, ...args: string[]) => {
      const result = await run(["session", "creds", ...args])
      expect(result.code, result.stderr).toBe(0)
      return result
    }

    await creds(first, "sync", "--slot", "work")
    const { cloudOwned } = JSON.parse(await readFile(file, "utf8"))
    expect(await readFile(file, "utf8")).toBe(`${JSON.stringify({ ...JSON.parse(meta), cloudOwned }, null, 2)}\n`)
    expect(await readFile(uploadsPath(), "utf8")).toContain('"version": 1797936261978.4062\n')
    expect((await creds(second, "sync", "--slot", "work")).stdout).toBe("claude/work: kyora cloud has this very login already; nothing sent\n")

    await creds(second, "return", "--slot", "work")
    const returned = join(home, ".local/state/kyora/returned.json")
    expect(await readFile(returned, "utf8")).toBe('{\n  "claude/work": 1797936261978.4062\n}\n')
    const { updatedAt } = JSON.parse(await readFile(file, "utf8"))
    expect(await readFile(file, "utf8")).toBe(`${JSON.stringify({ ...JSON.parse(meta), updatedAt }, null, 2)}\n`)

    const newer = "[kyora] claude/work: a newer login is available in kyora cloud; run `kyora session creds return --slot work` again\n"
    expect((await creds(first, "list")).stderr).toBe("")
    cloud.credentials.get("claude/work")!.version = tie + 2 ** -12
    expect((await creds(first, "list")).stderr).toBe(newer)
    expect((await creds(second, "list")).stderr).toBe(newer)
    expect(vmd.unauthorized).toBe(0)
  })
})
