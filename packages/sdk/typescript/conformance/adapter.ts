import { inspect } from "node:util"
import { answer } from "./calls.js"

for await (const line of console) {
  if (!line) break
  const stop = JSON.parse(line).op === "shutdown"
  console.log(stop ? '{"ok":true}' : await answer(line, inspect))
  if (stop) break
}
