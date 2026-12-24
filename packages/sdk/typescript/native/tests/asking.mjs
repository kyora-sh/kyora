// asking.mjs <engine> <server>: a program on a terminal; its imports are fixed, so that they need no permission
import { Kyora as Native } from "./native.mjs"
import { Kyora as Pure } from "./pure.mjs"

const [engine, baseUrl] = Deno.args
const ended = await (async () => {
  const kyora = new (engine === "pure" ? Pure : Native)({ baseUrl, token: "a-token-for-tests", retry: false })
  return [await kyora.health(), await kyora.health()].length
})().catch((error) => error.name)
console.log(`END ${ended}`)
