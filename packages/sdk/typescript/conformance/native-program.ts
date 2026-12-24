import { createInterface } from "node:readline"
import { inspect } from "node:util"
import { load } from "../src/addon.js"
import { own, plain } from "../src/plain.js"
import { answer } from "./calls.js"

if (!load() || !own(fetch) || !plain("http://127.0.0.1")) throw new Error("the addon would not run this program's calls")

for await (const line of createInterface({ input: process.stdin })) {
  if (!line) break
  const stop = JSON.parse(line).op === "shutdown"
  console.log(stop ? '{"ok":true}' : await answer(line, inspect))
  if (stop) break
}
