import { spec, surface } from "../contract.js"

const fault = Bun.argv[2]
let first = true
for await (const line of console) {
  if (!line) break
  const input = JSON.parse(line)
  if (input.op === "describe") {
    if (fault === "shutdown" && "KYORA_VMS_URL" in process.env) throw new Error("unexpected KYORA_VMS_URL")
    const methods = Object.keys(surface.methods).filter((method) => fault !== "method" || method !== "me")
    const defaults = { ...surface.defaults, baseUrl: spec.servers[0]!.url }
    console.log(JSON.stringify({ methods, defaults }))
  } else if (input.op === "shutdown") {
    console.log(JSON.stringify({ ok: fault !== "shutdown" || process.env.KYORA_TOKEN !== "env-test" }))
    break
  } else if (fault === "ownership") {
    const base = input.client.baseUrl
    const response = await fetch(base + "/v1/sandboxes", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": input.options.idempotencyKey },
      body: JSON.stringify(input.args.spec ?? { fromSnapshot: input.args.snapshot }),
    })
    const value = await response.json() as { ticket?: string; id?: string }
    const resource = value.ticket ? "/v1/queue/" + value.ticket : "/v1/sandboxes/" + value.id
    if (value.ticket) await fetch(base + resource + "?wait=25")
    await fetch(base + resource, { method: "DELETE" })
    console.log('{"result":null,"events":[]}')
  } else if (fault === "partial") {
    const response = await fetch(input.client.baseUrl + "/v1/storage/buckets/demo/o/dir/file")
    const reader = response.body!.getReader()
    const { value } = await reader.read()
    await reader.read().catch(() => {})
    console.log(JSON.stringify({ result: { base64: Buffer.from(value!).toString("base64") }, events: [] }))
  } else if (fault === "timeout") {
    const result = await (await fetch(input.client.baseUrl + "/v1/me")).json()
    console.log(JSON.stringify({ result, events: [] }))
  } else if (fault === "previous") {
    const path = input.method === "domains.delete" ? "/v1/domains/web.example.org" :
      input.method === "pages.delete" ? "/v1/pages/docs" : "/v1/snapshots/snap_a"
    const url = input.client.baseUrl + path
    await fetch(url, { method: "DELETE" })
    console.log('{"result":false,"events":[]}')
    if (first) setTimeout(() => fetch(url, { method: "DELETE" }), 20)
    first = false
  } else {
    const url = input.client.baseUrl + (fault === "path" ? "/v1/me" : "/v1/health")
    const headers = { authorization: `Bearer ${input.client.token ?? process.env.KYORA_TOKEN}`, "user-agent": input.client.userAgent }
    let result = null
    if (fault !== "missing") {
      const response = await fetch(url, { headers })
      if (response.ok && fault !== "result") result = await response.json()
      if (fault === "extra") await fetch(url, { headers })
    }
    console.log(JSON.stringify({ result, events: [], inspection: "client" }))
    if (fault === "late") setTimeout(() => fetch(url, { headers }), 20)
  }
}
