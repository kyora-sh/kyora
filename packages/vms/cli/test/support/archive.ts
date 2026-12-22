interface TarHeader {
  name: string
  type: "file" | "symlink" | "hardlink"
  linkname?: string
  mode: number
  size: number
  mtime: number
}

export function block(entry: TarHeader) {
  const bytes = Buffer.alloc(512)
  const octal = (offset: number, length: number, n: number) => bytes.write(n.toString(8).padStart(length - 1, "0"), offset)
  bytes.write(entry.name)
  octal(100, 8, entry.mode)
  octal(108, 8, 0)
  octal(116, 8, 0)
  octal(124, 12, entry.size)
  octal(136, 12, entry.mtime)
  bytes.fill(32, 148, 156)
  bytes[156] = { file: 48, hardlink: 49, symlink: 50 }[entry.type]
  bytes.write(entry.linkname ?? "", 157)
  bytes.write("ustar", 257)
  bytes.write("00", 263)
  octal(148, 7, bytes.reduce((sum, byte) => sum + byte, 0))
  bytes[154] = 0
  return bytes
}

export function hostileTar(): Blob {
  const entries: { header: TarHeader; data?: string }[] = [
    { header: { name: "../escape.txt", type: "file", mode: 0o644, size: 4, mtime: 0 }, data: "evil" },
    { header: { name: "/abs.txt", type: "file", mode: 0o644, size: 4, mtime: 0 }, data: "evil" },
    { header: { name: "evil", type: "symlink", linkname: "../../outside", mode: 0o777, size: 0, mtime: 0 } },
    { header: { name: "abs-link", type: "symlink", linkname: "/etc", mode: 0o777, size: 0, mtime: 0 } },
    { header: { name: "planted/pwned.txt", type: "file", mode: 0o644, size: 4, mtime: 0 }, data: "evil" },
    { header: { name: "hard", type: "hardlink", linkname: "../outside/x", mode: 0o644, size: 0, mtime: 0 } },
    { header: { name: "ok.txt", type: "file", mode: 0o4755, size: 4, mtime: 0 }, data: "fine" },
    { header: { name: "inner", type: "symlink", linkname: "ok.txt", mode: 0o777, size: 0, mtime: 0 } },
    { header: { name: "deep/up", type: "symlink", linkname: "..", mode: 0o777, size: 0, mtime: 0 } },
    { header: { name: "through", type: "symlink", linkname: "deep/up/../t", mode: 0o777, size: 0, mtime: 0 } },
  ]
  const parts: BlobPart[] = []
  for (const { header, data } of entries) {
    parts.push(block(header))
    if (data) parts.push(new TextEncoder().encode(data), new Uint8Array(512 - data.length))
  }
  parts.push(new Uint8Array(1024))
  return new Blob(parts)
}
