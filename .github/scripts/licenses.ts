// Writes the license texts of everything a Rust build of this repository links in.
//   bun .github/scripts/licenses.ts <crate> <target>[,<target>...] <file>
// Reads Cargo.lock, the sources cargo has fetched and the Rust toolchain's own; it builds nothing. The crates are the
// normal dependencies with the crate's default features, which is how all of them are built. A license that is not in
// ALLOWED, or a crate that ships no license text, is an error. licenses.musl.txt is the COPYRIGHT of the musl that Rust
// links in for its musl targets: the toolchain has that library but not its notices.
import { $ } from "bun"
import { existsSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"

const ALLOWED = new Set([
  "MIT",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "Zlib",
  "Unicode-3.0",
  "Unicode-DFS-2016",
  "MPL-2.0",
  // for data: the root certificates in webpki-roots
  "CDLA-Permissive-2.0",
])

/** what a crate carries under another license than its own */
const DATA: Record<string, string> = {
  psl: "with the Public Suffix List, MPL-2.0, source: https://publicsuffix.org/list/public_suffix_list.dat",
  "libsqlite3-sys": "with SQLite, which is in the public domain",
}

type Text = { name: string; text: string }
type Package = { id: string; name: string; version: string; source: string | null; license: string | null; repository: string | null; manifest_path: string }
type Part = { name: string; license: string; about: string; texts: Text[] }

/** whether an SPDX expression can be met with allowed licenses alone; one that can't be read is not */
export function allowed(expression: string): boolean {
  const tokens = expression.replaceAll("/", " OR ").match(/[()]|[^\s()]+/g) ?? []
  let readable = true
  const next = (token: string) => tokens[0] === token && tokens.shift() !== undefined
  const name = () => {
    const token = tokens.shift() ?? ""
    readable &&= !["", "(", ")", "AND", "OR", "WITH"].includes(token)
    return token
  }
  const either = (): boolean => {
    let met = all()
    while (next("OR")) met = all() || met
    return met
  }
  const all = (): boolean => {
    let met = one()
    while (next("AND")) met = one() && met
    return met
  }
  const one = (): boolean => {
    if (next("(")) {
      const met = either()
      readable &&= next(")")
      return met
    }
    const license = name()
    return ALLOWED.has(next("WITH") ? `${license} WITH ${name()}` : license)
  }
  return either() && readable && tokens.length === 0
}

const CODE = /\.(rs|c|cc|h|hpp|s|py|js|ts|json|toml|ya?ml|sh)$/i

/** the license and notice files of a crate, also those of the C code in its folders, and nothing when there are only notices; a COPYING beside a LICENSE is left out, as in the crates we have it is the choice not taken, like zstd's GPL */
export async function licenseFiles(dir: string): Promise<Text[]> {
  const entries = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
  const files = entries.map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/")).sort()
  const named = (pattern: RegExp) => files.filter((file) => pattern.test(file) && !CODE.test(file))
  const read = async (names: string[]) => (await Promise.all(names.map(async (name) => ({ name, text: await Bun.file(join(dir, name)).text() })))).filter(({ text }) => text.trim())
  const licenses = named(/(^|\/)(un)?licen[sc]e/i)
  const copying = named(/(^|\/)copying[^/]*$/i).filter((file) => !licenses.some((license) => dirname(license) === dirname(file)))
  const texts = await read([...licenses, ...copying])
  return texts.length ? [...texts, ...(await read(named(/(^|\/)(copyright|notice)/i)))] : []
}

/** the crates that `crate` of the workspace at `root` links in, without those that are `own`: the workspace's members */
async function dependencies(root: string, crate: string, targets: string[], features: string[] = [], env = process.env, own = (pkg: Package, members: string[]) => members.includes(pkg.id)): Promise<Part[]> {
  const found = new Map<string, Part>()
  for (const target of targets) {
    const [tree, { packages, workspace_members: members }] = await Promise.all([
      $`cargo tree --locked -p ${crate} ${features} --target ${target} -e normal --prefix none -f ${"{p}"}`.env(env).cwd(root).quiet().text(),
      $`cargo metadata --locked ${features} --format-version 1 --filter-platform ${target}`.env(env).cwd(root).quiet().json(),
    ])
    for (const [line] of tree.matchAll(/^\S+ v\S+/gm)) {
      // more than one when they come from different sources
      const same = (packages as Package[]).filter((pkg) => `${pkg.name} v${pkg.version}` === line)
      if (!same.length) throw new Error(`cargo metadata has no ${line}`)
      for (const pkg of same.filter((pkg) => !own(pkg, members) && !found.has(pkg.id))) {
        const about = [pkg.repository ?? `https://crates.io/crates/${pkg.name}`, DATA[pkg.name]].filter(Boolean).join(", ")
        found.set(pkg.id, { name: `${pkg.name} ${pkg.version}`, license: pkg.license ?? "", about, texts: await licenseFiles(dirname(pkg.manifest_path)) })
      }
    }
  }
  return [...found.values()]
}

/** Rust's standard library, what it brings along for Linux, and the crates in it, from the toolchain that builds the workspace at `root` */
async function standardLibrary(root: string, targets: string[]): Promise<Part[]> {
  const rustc = async (...args: string[]) => (await $`rustc ${args}`.cwd(root).quiet().text()).trim()
  const toolchain = await rustc("--print", "sysroot")
  const source = join(toolchain, "lib/rustlib/src/rust")
  const library = join(source, "library")
  if (!existsSync(join(library, "vendor"))) throw new Error("the toolchain lacks the standard library's source: rustup component add rust-src")
  // stable cargo reads the library's manifests only with RUSTC_BOOTSTRAP; what has no source there is Rust's own, also outside the workspace
  const crates = await dependencies(library, "std", targets, ["--features", "std/backtrace"], { ...process.env, RUSTC_BOOTSTRAP: "1" }, (pkg) => !pkg.source)

  const files = (await licenseFiles(source)).filter(({ name }) => !name.startsWith("library/vendor/"))
  const [libunwind, own] = [true, false].map((wanted) => files.filter(({ name }) => name.includes("/libunwind/") === wanted)) as [Text[], Text[]]
  const general = await Promise.all(["Apache-2.0", "Unicode-3.0"].map(async (name) => ({ name, text: await Bun.file(join(toolchain, `share/doc/rust/licenses/${name}.txt`)).text() })))
  const musl = [{ name: "COPYRIGHT", text: await Bun.file(join(import.meta.dir, "licenses.musl.txt")).text() }]
  return [
    { name: "Rust's standard library", license: "(MIT OR Apache-2.0) AND Apache-2.0 WITH LLVM-exception AND Unicode-3.0", about: await rustc("--version"), texts: [...general, ...own] },
    ...(targets.some((target) => target.includes("-linux-")) ? [{ name: "libunwind", license: "Apache-2.0 WITH LLVM-exception", about: "https://github.com/llvm/llvm-project", texts: libunwind }] : []),
    ...(targets.some((target) => target.endsWith("-musl")) ? [{ name: "musl", license: "MIT", about: "https://musl.libc.org, with the notices of musl 1.2.5", texts: musl }] : []),
    ...crates,
  ]
}

/** the file's text for one crate of the workspace at `root`; a text that several parts share is there once */
export async function thirdPartyLicenses(root: string, crate: string, targets: string[]): Promise<string> {
  const key = ({ name }: Part) => name.toLowerCase()
  const parts = [...(await dependencies(root, crate, targets)), ...(await standardLibrary(root, targets))].sort((a, b) => (key(a) < key(b) ? -1 : +(key(a) > key(b))))
  const problems = parts.flatMap(({ name, license, texts }) => [
    ...(allowed(license) ? [] : [`${name}: the license ${license || "it doesn't name"} is not allowed`]),
    ...(texts.length ? [] : [`${name}: has no license text`]),
  ])
  if (problems.length) throw new Error(problems.join("\n"))

  const shared = Map.groupBy(
    parts.flatMap(({ name, texts }) => texts.map((text) => ({ from: `${name}: ${text.name}`, text: text.text.replaceAll("\r\n", "\n").replace(/^\s*\n|\s+$/g, "") }))),
    ({ text }) => text,
  )
  const line = "-".repeat(80)
  return [
    `Software of others in ${crate} for ${targets.join(" and ")}, and its licenses`,
    "",
    ...new Set(parts.map(({ name, license, about }) => `${name} (${license}), ${about}`)),
    ...[...shared].flatMap(([text, from]) => ["", line, ...new Set(from.map((each) => each.from)), line, "", text]),
    "",
  ].join("\n")
}

if (import.meta.main) {
  const [crate, targets, file] = Bun.argv.slice(2)
  if (!crate || !targets || !file) throw new Error("usage: bun .github/scripts/licenses.ts <crate> <target>[,<target>...] <file>")
  const text = await thirdPartyLicenses(join(import.meta.dir, "../.."), crate, targets.split(",")).catch((error: Error) => {
    console.error(`${error.message}\n${"stderr" in error ? error.stderr : ""}`.trim())
    process.exit(1)
  })
  await Bun.write(resolve(file), text)
}
