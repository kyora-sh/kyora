import { join } from "node:path"
import { startWorkerd } from "./workerd.js"

// the arguments are compatibility flags; without any, Node compatibility is on, as for a new Worker
const worker = await startWorkerd(join(import.meta.dir, "worker.ts"), {
  built: true, flags: process.argv.slice(2), env: { KYORA_TOKEN: process.env.KYORA_TOKEN ?? "" },
})
try {
  for await (const line of console) {
    if (!line) break
    if (JSON.parse(line).op === "shutdown") {
      console.log('{"ok":true}')
      break
    }
    const response = await fetch(worker.url, { method: "POST", body: line })
    const reply = await response.text()
    if (!response.ok) throw new Error(`the worker failed: ${response.status} ${reply}`)
    console.log(reply)
  }
} finally {
  await worker.stop()
}
