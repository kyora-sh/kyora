import { spec, surface } from "../contract.js"

const fault = Bun.argv[2]
for await (const line of console) {
  if (!line) break
  const input = JSON.parse(line)
  if (input.op === "describe") {
    const methods = Object.keys(surface.methods).filter((method) => fault !== "method" || method !== "me")
    const defaults = { ...surface.defaults, baseUrl: spec.servers[0]!.url }
    console.log(JSON.stringify({ methods, defaults }))
  } else if (input.op === "shutdown") {
    console.log('{"ok":true}')
    break
  } else {
    const url = input.client.baseUrl + (fault === "path" ? "/v1/me" : "/v1/health")
    const headers = { authorization: `Bearer ${input.client.token}`, "user-agent": input.client.userAgent }
    let result = null
    if (fault !== "missing") {
      const response = await fetch(url, { headers })
      if (response.ok && fault !== "result") result = await response.json()
      if (fault === "extra") await fetch(url, { headers })
    }
    console.log(JSON.stringify({ result, events: [], inspection: "client" }))
  }
}
