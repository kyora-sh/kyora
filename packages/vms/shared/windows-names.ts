/**
 * An archive name Windows' tar would rewrite rather than refuse: it strips a leading / or drive (the Linux agent
 * refuses those), turns a character no Windows name may hold into `_`, or a `\` into a separator, which could land
 * on another file.
 */
function unsafeName(name: string): boolean {
  return name.startsWith("/") || name.split("/").includes("..") || /[\\:*?"<>|\u0000-\u001f]/.test(name)
}

/**
 * Reads an archive's names one by one and says why Windows can't take one, or null. Windows names ignore case and
 * trailing dots and spaces: a second spelling of one path would replace the first file without a word, and so would
 * a directory spelled like a file. Compare the spelling of implicit directories too.
 */
export class WindowsNames {
  /** by the path as Windows compares it, the spelling it came with: every entry, the files, the directories above entries */
  private readonly entries = new Map<string, string>()
  private readonly files = new Set<string>()
  private readonly parents = new Map<string, string>()

  fault(name: string, directory: boolean): string | null {
    if (unsafeName(name)) return `${name.slice(0, 256)} is absolute, holds .. or a character no Windows name may hold`
    const twin = (seen: string | undefined, path: string) => (seen === undefined || seen === path ? null : `${name.slice(0, 256)} and ${seen.slice(0, 256)} are one name on Windows`)
    const parts = name.split("/").filter((part) => part !== "" && part !== ".")
    let path = ""
    let key = ""
    for (const [index, part] of parts.entries()) {
      path += `${index ? "/" : ""}${part}`
      const normalized = part.replace(/[. ]+$/, "").toLowerCase()
      if (!normalized || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/.test(normalized)) {
        return `${name.slice(0, 256)} contains a reserved Windows name`
      }
      key += `${index ? "/" : ""}${normalized}`
      const conflict = twin(this.entries.get(key), path) ?? twin(this.parents.get(key), path)
      if (conflict) return conflict
      const isDirectory = index < parts.length - 1 || directory
      if (isDirectory ? this.files.has(key) : this.parents.has(key)) {
        return `${path.slice(0, 256)} is both a file and directory on Windows`
      }
      if (isDirectory) this.parents.set(key, path)
    }
    this.entries.set(key, path)
    if (!directory) this.files.add(key)
    return null
  }
}
