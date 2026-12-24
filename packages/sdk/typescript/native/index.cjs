const { Deno, process } = globalThis

/** Whether this system's libc is musl. Deno's report has a glibc version of its own, whatever it runs on */
function musl() {
  if (Deno) return Deno.build.env === "musl"
  const { report } = process
  const { excludeNetwork } = report
  // the report would look up the name of every connection's other end
  report.excludeNetwork = true
  try {
    return !report.getReport().header.glibcVersionRuntime
  } finally {
    report.excludeNetwork = excludeNetwork
  }
}

module.exports = musl() ? require("./kyora.musl.node") : require("./kyora.gnu.node")
