// handover.mjs <engine> <way> <case>: calls to a server whose certificate the runtime trusts and the crate doesn't
const wait = (ms) => new Promise((after) => setTimeout(after, ms))
const chunk = (n, size) => new Uint8Array(size).fill(n + 1)

/** a source that notes each time it is asked, and gives each chunk once */
function source(events, count, size, { lag = 0, fails = Infinity } = {}) {
  let at = 0
  return new ReadableStream({
    async pull(controller) {
      const n = at++
      events.push(n)
      if (lag) await wait(lag)
      if (n === fails) controller.error(new Error("the source broke"))
      else if (n === count) controller.close()
      else controller.enqueue(chunk(n, size))
    },
    cancel: () => void events.push("cancelled"),
  }, { highWaterMark: 0 })
}

const call = (run, more = {}) => ({ run, ...more })
/** each gives what is to be the same; `delay`: a connection takes that long */
export const handovers = {
  "two calls": call(async (k) => {
    const first = await k.networks.list()
    // so that the connection is free again
    await wait(100)
    return [first, await k.networks.list()]
  }),
  "many at once": call((k) => Promise.all(Array.from({ length: 12 }, () => k.networks.list()))),
  "bytes": call((k) => k.files.uploadTar("sb", chunk(4, 100_000))),
  "a stream": call((k, events) => k.files.uploadTar("sb", source(events, 10, 70_000))),
  "a slow stream": call((k, events) => k.files.uploadTar("sb", source(events, 6, 1000, { lag: 20 }))),
  "a stream in parts": call((k, events) => k.files.uploadTar("sb", source(events, 70, 1 << 20))),
  "a stream that breaks": call((k, events) => k.files.uploadTar("sb", source(events, 9, 1000, { fails: 3 }))),
  "an object": call((k, events) => k.storage.objects.put("b", "k", source(events, 3, 1000), { contentType: "text/plain" })),
  "a command": call(async (k, events) => { const { stdout, stderr, exitCode } = await k.exec.run("sb", { cmd: ["x"], key: "k" }, { onOutput: (stream, bytes) => void events.push(`${stream} ${bytes.length}`) }); return [stdout.length, stderr.length, exitCode] }),
  "a create": call((k, events) => k.sandboxes.create({ wait: 60 }, { idempotencyKey: "mine", onQueued: ({ position }) => void events.push(`queued ${position}`), onReplayed: (replayed) => void events.push(`replayed ${replayed}`) })),
  "a download": call(async (k) => (await new Response(await k.files.downloadTar("sb", ["a"])).bytes()).length),
  "a delete": call((k) => k.sandboxes.delete("sb")),
  "tries": call((k) => k.regions()),
  "no tries": call((k) => k.regions({ retry: false })),
  "a time limit": call((k) => k.me({ timeoutMs: 2200 }), { delay: 600 }),
  "a time limit in the options of a create": call((k) => k.sandboxes.create({}, { timeoutMs: 400 }), { delay: 600 }),
  "an abort": call((k) => { const abort = new AbortController(); setTimeout(() => abort.abort("enough"), 2200); return k.me({ signal: abort.signal }) }, { delay: 600 }),
}

if (process.env.BASE) {
  const [engine, way, name] = process.argv.slice(2)
  if (process.env.FORGET) delete process.env.NODE_EXTRA_CA_CERTS
  const { Kyora } = await import(`./${engine}.mjs`)
  const kyora = new Kyora({ baseUrl: `${process.env.BASE}/${way}`, token: "a-token-for-tests", retry: { maxAttempts: 3, baseDelayMs: 2, maxDelayMs: 5 } })
  const events = []
  // the addon is loaded by then and has read its certificates, which takes its time when many programs start at once
  await new Kyora({ baseUrl: "https://127.0.0.1:9", token: "a-token-for-tests", retry: false }).health().catch(() => {})
  const begun = performance.now()
  const ended = await handovers[name].run(kyora, events).then((value) => ["ok", value], (error) => ["failed", error?.message ?? error, error?.code, error?.operation])
  const took = performance.now() - begun
  await wait(50)
  console.log(JSON.stringify({ last: JSON.stringify({ ended, events }), seen: false, took }))
  process.exit(0)
}
