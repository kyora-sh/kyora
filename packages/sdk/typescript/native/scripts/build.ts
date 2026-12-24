// Builds the addon for one platform of ../platforms.json, on a runner of that platform:
//   bun packages/sdk/typescript/native/scripts/build.ts <target> <output dir>
// The file is called <target>.node, which is what pack.ts looks for. Linux needs uv, for zig.
import { $ } from "bun"
import { copyFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { listed } from "./pack.js"

const root = resolve(import.meta.dir, "../../../../..")
const ZIG = ["uvx", "--from", "cargo-zigbuild==0.24.1", "--with", "ziglang==0.17.1", "cargo-zigbuild", "zigbuild"]

const [target, out] = Bun.argv.slice(2)
if (!out || !listed.platforms.some((platform) => platform.target === target)) throw new Error("usage: bun build.ts <target> <output dir>")

const linux = target!.includes("linux")
// zig links against the old glibc, and against musl, from any Linux
const command = linux ? [...ZIG, "--target", target!.replace(/gnu$/, "gnu.2.17")] : ["cargo", "build", "--target", target!]
// a library for musl has to use the libc of its process; Node.js has no Visual C++ runtime to offer, so Windows gets it built in
const flags = target!.endsWith("musl") ? "-C target-feature=-crt-static" : target!.endsWith("msvc") ? "-C target-feature=+crt-static" : ""
await $`${command} --release --locked -p kyora-node`.cwd(root).env({ ...Bun.env, RUSTFLAGS: flags })
const library = linux ? "libkyora_node.so" : target!.includes("windows") ? "kyora_node.dll" : "libkyora_node.dylib"
await mkdir(out, { recursive: true })
await copyFile(join(root, "target", target!, "release", library), join(out, `${target}.node`))
