/** the calls the tests make, and which classes make them */
export function calls({ Kyora }, baseUrl, config = {}) {
  const kyora = new Kyora({ baseUrl, token: "a-token-for-tests", ...config })
  return {
    request: (options = {}) => kyora.transport.jsonWithStatus("getHealth", {}, options),
    create: (spec, options) => kyora.sandboxes.create(spec, options),
    restore: (options) => kyora.snapshots.restore("sn", {}, options),
    exec: (request, options) => kyora.exec.run("sb", request, options),
    attach: (id, options) => kyora.exec.attach("sb", id, options),
    open: (options) => kyora.files.downloadTar("sb", ["a"], options),
    upload: (archive, options) => kyora.files.uploadTar("sb", archive, options),
    put: (data, options) => kyora.storage.objects.put("b", "k", data, options),
    get: (options) => kyora.storage.objects.get("b", "k", options),
    getStream: (options) => kyora.storage.objects.getStream("b", "k", options),
    head: (options) => kyora.storage.objects.head("b", "k", options),
  }
}

export const load = (engine, from = ".", copy = "") => import(`${from}/${engine === "pure" ? "pure" : globalThis.Bun ? "told" : "native"}.mjs${copy}`)

/** more than this goes up in parts, in the classes of `small` */
export const SINGLE = 100_000
export const small = (engine) => load(engine, "./small")
