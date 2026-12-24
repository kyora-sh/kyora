import { $ } from "bun"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { allowed, thirdPartyLicenses } from "./licenses"

test.each([
  ["MIT", true],
  ["MIT/Apache-2.0", true],
  ["GPL-3.0-only OR MIT", true],
  ["MIT OR GPL-3.0-only", true],
  ["GPL-3.0-only AND MIT", false],
  ["MIT AND GPL-3.0-only", false],
  ["(MIT OR GPL-3.0-only) AND Unicode-3.0", true],
  ["(MIT OR Apache-2.0) AND GPL-3.0-only", false],
  ["MIT OR Apache-2.0 AND GPL-3.0-only", true],
  ["(MIT OR Apache-2.0) AND (GPL-3.0-only OR ISC)", true],
  ["Apache-2.0 WITH LLVM-exception", true],
  ["MIT WITH LLVM-exception", false],
  ["GPL-2.0-only WITH Classpath-exception-2.0", false],
  ["mit", false],
  ["MIT Apache-2.0", false],
  ["(MIT", false],
  ["MIT)", false],
  ["MIT AND", false],
  ["MIT OR", false],
  ["MIT/", false],
  ["MIT OR )", false],
  ["MIT OR (", false],
  ["MIT OR AND", false],
  ["MIT OR (GPL-3.0-only", false],
  ["MIT OR GPL-2.0-only WITH", false],
  ["", false],
])("%p: %p", (expression, expected) => {
  expect(allowed(expression)).toBe(expected)
})

let root: string
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "kyora-licenses-")))
})
afterAll(() => rm(root, { recursive: true, force: true }))

type Crate = { license?: string; files?: Record<string, string> }

/** a package `app` that depends on `crates`, and on `others` as `more` of its manifest says, which cargo finds in a folder instead of on crates.io */
async function app(name: string, crates: Record<string, Crate>, others: Record<string, Crate> = {}, more = "") {
  const dir = join(root, name)
  const write = (files: Record<string, string>) => Promise.all(Object.entries(files).map(([file, text]) => Bun.write(join(dir, file), text)))
  await write({
    ".cargo/config.toml": '[source.crates-io]\nreplace-with = "folder"\n[source.folder]\ndirectory = "vendor"\n',
    "Cargo.toml": `[package]\nname = "app"\nedition = "2021"\n[dependencies]\n${Object.keys(crates).map((crate) => `${crate} = "1"\n`).join("")}${more}`,
    "src/lib.rs": "",
    "rust-toolchain.toml": await Bun.file(join(import.meta.dir, "../../rust-toolchain.toml")).text(),
  })
  for (const [crate, { license, files = { LICENSE: `the text of ${crate}` } }] of Object.entries({ ...crates, ...others })) {
    await write(
      Object.fromEntries(
        Object.entries({
          "Cargo.toml": `[package]\nname = "${crate}"\nversion = "1.0.0"\nedition = "2021"\n${license ? `license = "${license}"\n` : ""}`,
          ".cargo-checksum.json": JSON.stringify({ files: {}, package: "0".repeat(64) }),
          "src/lib.rs": "",
          ...files,
        }).map(([file, text]) => [`vendor/${crate}/${file}`, text]),
      ),
    )
  }
  await $`cargo generate-lockfile --offline`.cwd(dir).quiet()
  return dir
}

test("names what is linked in, with every text once", async () => {
  const dir = await app(
    "good",
    {
      one: { license: "MIT", files: { "LICENSE-MIT": "\nshared text\n", "NOTICE.txt": "the notice of one" } },
      two: { license: "ISC OR GPL-3.0-only", files: { "license-isc": "shared text\r\n", "c/LICENSE": "the text of the C code", "c/COPYING": "the choice not taken", "d/LICENSES/ISC.txt": "the text in a folder", "src/license.rs": "code" } },
      three: { license: "Unlicense OR MIT", files: { COPYING: "the text of three", COPYRIGHT: "the authors of three" } },
    },
    {
      builds: { license: "GPL-3.0-only" },
      tests: { license: "GPL-3.0-only" },
      elsewhere: { license: "MIT" },
    },
    '[build-dependencies]\nbuilds = "1"\n[dev-dependencies]\ntests = "1"\n[target.\'cfg(windows)\'.dependencies]\nelsewhere = "1"\n',
  )
  const linux = await thirdPartyLicenses(dir, "app", ["x86_64-unknown-linux-musl"])
  expect(linux).toStartWith("Software of others in app for x86_64-unknown-linux-musl, and its licenses\n\n")
  expect(linux).toContain("\none 1.0.0 (MIT), https://crates.io/crates/one\n")
  expect(linux).toContain("\none 1.0.0: LICENSE-MIT\ntwo 1.0.0: license-isc\n")
  expect(linux.split("shared text")).toHaveLength(2)
  for (const part of ["the notice of one", "the text of the C code", "the text in a folder", "the text of three", "the authors of three", "\nRust's standard library (", "\nmusl (MIT), https://musl.libc.org, with the notices of musl 1.2.5\n", "\nlibunwind (", "Valentin Ochs", "Nicholas J. Kain", "1999-2019, Arm Limited"]) expect(linux).toContain(part)
  // the crates in the standard library change with Rust
  const library = (linux.match(/^\S+ \d\S* \(/gm) ?? []).filter((line) => !/^(one|two|three) /.test(line))
  expect(library.length).toBeGreaterThan(0)
  expect(linux).not.toMatch(/the choice not taken|^(builds|tests|elsewhere|app|std|core) \d/m)

  const glibc = await thirdPartyLicenses(dir, "app", ["x86_64-unknown-linux-gnu"])
  expect(glibc.match(/^(musl|libunwind) /gm)).toEqual(["libunwind "])

  const both = await thirdPartyLicenses(dir, "app", ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"])
  expect(both).not.toMatch(/^(musl|libunwind|addr2line) /m)
  expect(both.match(/^(one|elsewhere) .* \(.*$/gm)).toEqual(["elsewhere 1.0.0 (MIT), https://crates.io/crates/elsewhere", "one 1.0.0 (MIT), https://crates.io/crates/one"])
})

test("looks at a crate from a folder, also when crates.io has one of the same name and version", async () => {
  const manifest = '[package]\nname = "same"\nversion = "1.0.0"\nedition = "2021"\n'
  await Promise.all([Bun.write(join(root, "same/src/lib.rs"), ""), Bun.write(join(root, "same/LICENSE"), "the text of the folder"), Bun.write(join(root, "same/Cargo.toml"), `${manifest}license = "ISC"\n`)])
  const dir = await app("folder", { same: { license: "MIT" } }, {}, 'other = { package = "same", path = "../same" }\n')
  const text = await thirdPartyLicenses(dir, "app", ["x86_64-unknown-linux-musl"])
  for (const part of ["\nsame 1.0.0 (MIT), ", "\nsame 1.0.0 (ISC), ", "the text of same", "the text of the folder"]) expect(text).toContain(part)

  await Bun.write(join(root, "same/Cargo.toml"), `${manifest}license = "GPL-3.0-only"\n`)
  await expect(thirdPartyLicenses(dir, "app", ["x86_64-unknown-linux-musl"])).rejects.toThrow(new Error("same 1.0.0: the license GPL-3.0-only is not allowed"))
})

test.each<[string, Crate, string]>([
  ["a license that is not allowed", { license: "MIT AND GPL-3.0-only" }, "bad 1.0.0: the license MIT AND GPL-3.0-only is not allowed"],
  ["no license", {}, "bad 1.0.0: the license it doesn't name is not allowed"],
  ["no license text", { license: "MIT", files: {} }, "bad 1.0.0: has no license text"],
  ["only a notice", { license: "MIT", files: { NOTICE: "a notice", COPYRIGHT: "the authors" } }, "bad 1.0.0: has no license text"],
  ["an empty license text", { license: "MIT", files: { LICENSE: "\n" } }, "bad 1.0.0: has no license text"],
])("refuses a crate with %s", async (name, bad, message) => {
  const dir = await app(name.replaceAll(" ", "-"), { bad, fine: { license: "MIT" } })
  await expect(thirdPartyLicenses(dir, "app", ["x86_64-unknown-linux-musl"])).rejects.toThrow(new Error(message))
})
