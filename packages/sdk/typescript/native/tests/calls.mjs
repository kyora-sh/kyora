/** the calls the tests make, and which classes make them */
export function calls({ Kyora }, baseUrl, config = {}) {
  const kyora = new Kyora({ baseUrl, token: "a-token-for-tests", ...config })
  return {
    request: (options = {}) => kyora.transport.jsonWithStatus("getHealth", {}, options),
    create: (spec, options) => kyora.sandboxes.create(spec, options),
    exec: (request, options) => kyora.exec.run("sb", request, options),
    attach: (id, options) => kyora.exec.attach("sb", id, options),
    open: (options) => kyora.files.downloadTar("sb", ["a"], options),
    upload: (archive, options) => kyora.files.uploadTar("sb", archive, options),
    head: (options) => kyora.storage.objects.head("b", "k", options),
  }
}

export const load = (engine, from = ".", copy = "") => import(`${from}/${engine === "pure" ? "pure" : globalThis.Bun ? "told" : "native"}.mjs${copy}`)
